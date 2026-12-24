/**
 * `import`, `export` and `exportModel` on the scripted transport, which stands for a server's
 * endpoints: what each sends, how each reads the answer, and that each is admitted, under the
 * request timeout, and refused after a failed start. Ported in part from 2.2.2's
 * `unit/import/import-failures.test.ts`: the failures of a 422 answer are read by the server's
 * kind, the first hundred kept and every one counted; a 200 is success whatever it holds.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Database, Namespace } from "../../../../sdk/src/Brand.ts";
import type * as Capability from "../../../../sdk/src/Capability.ts";
import {
    type ServerFeature,
    SurrealConnectionUnavailableError,
    SurrealEncodeError,
    SurrealHttpError,
    SurrealImportError,
    SurrealProtocolError,
    SurrealQueryError,
    SurrealThrownError,
    SurrealTimeoutError,
    SurrealUnsupportedFeatureError,
    serverFeatures,
} from "../../../../sdk/src/errors.ts";
import { supports } from "../../../../sdk/src/internal/version.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import * as TestTransport from "../../../../sdk/src/testing/TestTransport.ts";
import type { EndpointAnswer, EndpointRequest } from "../../../../sdk/src/transport/Transport.ts";

const utf8 = new TextEncoder();
const cbor = new CborCodec({});

const answer = (status: number, body: string | Uint8Array = ""): EndpointAnswer => ({
    status,
    contentType: null,
    body: typeof body === "string" ? utf8.encode(body) : body,
});

/** A server whose endpoints answer `reply`, recording each request. */
const scripted = (
    reply: (request: EndpointRequest) => EndpointAnswer,
    features?: ReadonlyArray<ServerFeature>,
) => {
    const asked: Array<EndpointRequest> = [];
    const layer = Surreal.layer({ namespace: Namespace("n"), database: Database("d") }).pipe(
        Layer.provideMerge(
            TestTransport.layer({
                ...(features === undefined ? {} : { features }),
                endpoints: (request) =>
                    Effect.sync(() => {
                        asked.push(request);
                        return reply(request);
                    }),
            }),
        ),
    );
    return { asked, layer };
};

const run = <A, E>(
    layer: Layer.Layer<
        Surreal | TestTransport.TestTransport | Capability.Endpoints | Capability.Transfer,
        unknown
    >,
    program: Effect.Effect<A, E, Surreal | Capability.Endpoints | Capability.Transfer>,
) => Effect.runPromise(Effect.scoped(Effect.exit(program).pipe(Effect.provide(layer))));

/** Runs `use` with the client. */
const withDb = <A, E, R>(use: (db: Surreal["Service"]) => Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
        return yield* use(yield* Surreal);
    });

/** The error an exit failed with, or `undefined`. */
const errorOf = <A, E>(exit: Exit.Exit<A, E>): E | undefined => {
    if (Exit.isSuccess(exit)) return undefined;
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" ? found.value : undefined;
};

/** An import's answer that lists these statements, in CBOR, as the client asks for it. */
const failed = (entries: ReadonlyArray<object>) => cbor.encode(entries);

/** Every feature but the import's report of its failures: a server before 3.1. */
const before31 = serverFeatures.filter((feature) => feature !== "import-failures");

describe("import", () => {
    test("uploads the text to /import, asking for JSON, and a 200 is success", async () => {
        const { asked, layer } = scripted(() => answer(200, cbor.encode([])));
        const exit = await run(
            layer,
            withDb((db) => db.import("OPTION IMPORT; CREATE a;")),
        );
        expect(exit).toEqual(Exit.void);
        expect(asked).toHaveLength(1);
        expect(asked[0]?.method).toBe("POST");
        expect(asked[0]?.path).toBe("/import");
        expect(asked[0]?.headers?.Accept).toBe("application/cbor");
        expect(asked[0]?.body).toBe("OPTION IMPORT; CREATE a;");
    });

    test("a 200 that lists failed statements is success, as a server before 3.1 answers", async () => {
        const { layer } = scripted(
            () => answer(200, failed([{ status: "ERR", result: "An error occurred: boom" }])),
            before31,
        );
        const exit = await run(
            layer,
            withDb((db) => db.import("THROW 'boom';")),
        );
        expect(exit).toEqual(Exit.void);
    });

    test("a 422 fails with SurrealImportError: each failure read by the server's kind", async () => {
        const { layer } = scripted(() =>
            answer(
                422,
                failed([
                    { kind: "Thrown", result: "An error occurred: boom", status: "ERR" },
                    {
                        kind: "AlreadyExists",
                        details: { kind: "Record", details: { id: "a:1" } },
                        result: "Database record `a:1` already exists",
                        status: "ERR",
                    },
                ]),
            ),
        );
        const exit = await run(
            layer,
            withDb((db) => db.import("OPTION IMPORT; THROW 'boom';")),
        );
        const error = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : undefined;
        expect(error?._tag).toBe("Some");
        const found = error?._tag === "Some" ? error.value : undefined;
        expect(found).toBeInstanceOf(SurrealImportError);
        if (!(found instanceof SurrealImportError)) return;
        expect(found.failed).toBe(2);
        expect(found.failures).toHaveLength(2);
        expect(found.failures[0]).toBeInstanceOf(SurrealThrownError);
        expect(found.failures[0]?.message).toBe("An error occurred: boom");
        expect(found.failures[1]?._tag).toBe("SurrealAlreadyExistsError");
    });

    test("a 200 that lists failed statements fails with them from 3.1, as 3.1 and 3.2 answer", async () => {
        const { layer } = scripted(() =>
            answer(
                200,
                failed([
                    { status: "OK", result: [] },
                    { kind: "Thrown", result: "An error occurred: boom", status: "ERR" },
                ]),
            ),
        );
        const error = errorOf(
            await run(
                layer,
                withDb((db) => db.import("OPTION IMPORT;")),
            ),
        );
        expect(error).toBeInstanceOf(SurrealImportError);
        expect(error instanceof SurrealImportError ? error.failed : 0).toBe(1);
    });

    test("before 3.1 a status other than 200 is the status, whatever it lists", async () => {
        const { layer } = scripted(
            () => answer(422, failed([{ kind: "Thrown", result: "boom", status: "ERR" }])),
            before31,
        );
        const error = errorOf(
            await run(
                layer,
                withDb((db) => db.import("OPTION IMPORT;")),
            ),
        );
        expect(error).toBeInstanceOf(SurrealHttpError);
    });

    test("keeps the first hundred failures and counts every one", async () => {
        const entries = Array.from({ length: 150 }, (_, index) => ({
            kind: "Query",
            result: `failure ${index}`,
            status: "ERR",
        }));
        const { layer } = scripted(() => answer(422, failed(entries)));
        const exit = await run(
            layer,
            withDb((db) => db.import("OPTION IMPORT;")),
        );
        const found = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : undefined;
        const error = found?._tag === "Some" ? found.value : undefined;
        expect(error).toBeInstanceOf(SurrealImportError);
        if (!(error instanceof SurrealImportError)) return;
        expect(error.failed).toBe(150);
        expect(error.failures).toHaveLength(100);
        expect(error.failures[99]).toBeInstanceOf(SurrealQueryError);
        expect(error.failures[99]?.message).toBe("failure 99");
    });

    test("an answer that cannot be read fails with SurrealProtocolError", async () => {
        for (const status of [200, 422]) {
            const { layer } = scripted(() => answer(status, "not cbor"));
            const error = errorOf(
                await run(
                    layer,
                    withDb((db) => db.import("OPTION IMPORT;")),
                ),
            );
            expect(error).toBeInstanceOf(SurrealProtocolError);
        }
    });

    test("a 422 that lists no failure is the status", async () => {
        const { layer } = scripted(() => answer(422, cbor.encode([])));
        const error = errorOf(
            await run(
                layer,
                withDb((db) => db.import("OPTION IMPORT;")),
            ),
        );
        expect(error).toBeInstanceOf(SurrealHttpError);
        expect(error instanceof SurrealHttpError ? error.status : 0).toBe(422);
    });

    test("another status fails with SurrealHttpError and the server's text, sent once", async () => {
        const { asked, layer } = scripted(() =>
            answer(400, "Import requires `OPTION IMPORT;` as the first statement"),
        );
        const exit = await run(
            layer,
            withDb((db) => db.import("CREATE a;")),
        );
        expect({ ...errorOf(exit) }).toEqual({
            ...new SurrealHttpError({
                status: 400,
                body: "Import requires `OPTION IMPORT;` as the first statement",
            }),
        });
        expect(asked).toHaveLength(1);
    });

    test("the client's request timeout does not apply to an import, as in 2.2.2", async () => {
        // Both the client and the transport have a limit of two seconds; the import takes a minute.
        const layer = Surreal.layer({ requestTimeout: "2 seconds" }).pipe(
            Layer.provideMerge(
                TestTransport.layer({
                    requestTimeout: "2 seconds",
                    endpoints: () =>
                        Effect.as(Effect.sleep("1 minute"), answer(200, cbor.encode([]))),
                }),
            ),
        );
        const exit = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const fiber = yield* Effect.forkChild(Effect.exit(db.import("OPTION IMPORT;")));
                    for (let turn = 0; turn < 16; turn++) yield* Effect.yieldNow;
                    yield* TestClock.adjust("1 minute");
                    return yield* Fiber.join(fiber);
                }),
            ).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
        );
        expect(exit).toEqual(Exit.void);
    });

    test("a limit of withRequestTimeout does apply, and fails it sent", async () => {
        const layer = Surreal.layer().pipe(
            Layer.provideMerge(
                TestTransport.layer({
                    endpoints: () =>
                        Effect.as(Effect.sleep("1 minute"), answer(200, cbor.encode([]))),
                }),
            ),
        );
        const exit = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const fiber = yield* Effect.forkChild(
                        Effect.exit(
                            db
                                .import("OPTION IMPORT;")
                                .pipe(Surreal.withRequestTimeout("5 seconds")),
                        ),
                    );
                    for (let turn = 0; turn < 16; turn++) yield* Effect.yieldNow;
                    yield* TestClock.adjust("5 seconds");
                    return yield* Fiber.join(fiber);
                }),
            ).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
        );
        expect({ ...errorOf(exit) }).toEqual({ ...new SurrealTimeoutError({ sent: true }) });
    });

    test("after a failed background start, nothing is sent", async () => {
        const asked: Array<EndpointRequest> = [];
        const layer = Surreal.layer({ startup: "background", namespace: Namespace("n") }).pipe(
            Layer.provideMerge(
                TestTransport.layer({
                    script: {
                        use: () =>
                            Effect.fail(
                                new SurrealQueryError({
                                    message: "refused",
                                    code: 0,
                                    details: undefined,
                                    statement: undefined,
                                }),
                            ),
                    },
                    endpoints: (request) =>
                        Effect.sync(() => {
                            asked.push(request);
                            return answer(200);
                        }),
                }),
            ),
        );
        const exit = await run(
            layer,
            withDb((db) => db.import("OPTION IMPORT;")),
        );
        const found = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : undefined;
        const error = found?._tag === "Some" ? found.value : undefined;
        expect(error).toBeInstanceOf(SurrealConnectionUnavailableError);
        expect(asked).toHaveLength(0);
    });
});

describe("export", () => {
    test("asks /export for text, with every option sent by its name and none added", async () => {
        const { asked, layer } = scripted(() => answer(200, "OPTION IMPORT;\n"));
        const exit = await run(
            layer,
            withDb((db) =>
                db.export({
                    users: true,
                    accesses: false,
                    params: true,
                    functions: false,
                    analyzers: true,
                    apis: false,
                    buckets: true,
                    modules: false,
                    configs: true,
                    tables: ["a", "b"],
                    versions: false,
                    records: true,
                    sequences: false,
                    v3: true,
                }),
            ),
        );
        expect(exit).toEqual(Exit.succeed("OPTION IMPORT;\n"));
        expect(asked[0]?.method).toBe("POST");
        expect(asked[0]?.path).toBe("/export");
        expect(asked[0]?.headers).toEqual({
            "Content-Type": "application/cbor",
            Accept: "plain/text",
        });
        const body = asked[0]?.body;
        expect(body).toBeInstanceOf(Uint8Array);
        expect(body instanceof Uint8Array ? cbor.decode<unknown>(body) : undefined).toEqual({
            users: true,
            accesses: false,
            params: true,
            functions: false,
            analyzers: true,
            apis: false,
            buckets: true,
            modules: false,
            configs: true,
            tables: ["a", "b"],
            versions: false,
            records: true,
            sequences: false,
            v3: true,
        });
    });

    test("an option left out is not sent, and a field it does not have is not read", async () => {
        const { asked, layer } = scripted(() => answer(200, ""));
        const options = { tables: false, signal: "not an option" };
        await run(
            layer,
            withDb((db) => db.export(options)),
        );
        const body = asked[0]?.body;
        expect(body instanceof Uint8Array ? cbor.decode<unknown>(body) : undefined).toEqual({
            tables: false,
        });
    });

    test("a status other than 200 fails with SurrealHttpError", async () => {
        const { layer } = scripted(() => answer(403, "denied"));
        const exit = await run(
            layer,
            withDb((db) => db.export()),
        );
        expect({ ...errorOf(exit) }).toEqual({
            ...new SurrealHttpError({ status: 403, body: "denied" }),
        });
    });
});

describe("exportModel", () => {
    test("asks /ml/export/<name>/<version> and answers the bytes", async () => {
        const bytes = new Uint8Array([1, 2, 3]);
        const { asked, layer } = scripted(() => answer(200, bytes));
        const exit = await run(
            layer,
            withDb((db) => db.exportModel({ name: "prediction", version: "1.0.0" })),
        );
        expect(exit).toEqual(Exit.succeed(bytes));
        expect(asked[0]?.method).toBe("GET");
        expect(asked[0]?.path).toBe("/ml/export/prediction/1.0.0");
        expect(asked[0]?.body).toBeUndefined();
    });

    test("exportModelStream asks /ml/export/<name>/<version> and streams the bytes", async () => {
        const bytes = new Uint8Array([4, 5, 6]);
        const { asked, layer } = scripted(() => answer(200, bytes));
        const exit = await run(
            layer,
            withDb((db) =>
                Stream.runCollect(db.exportModelStream({ name: "prediction", version: "1.0.0" })),
            ),
        );
        expect(exit).toEqual(Exit.succeed([bytes]));
        expect(asked).toHaveLength(1);
        expect(asked[0]?.method).toBe("GET");
        expect(asked[0]?.path).toBe("/ml/export/prediction/1.0.0");
        expect(asked[0]?.body).toBeUndefined();
    });

    test("a model's name and version are each one path segment", async () => {
        const { asked, layer } = scripted(() => answer(200, new Uint8Array()));
        await run(
            layer,
            withDb((db) => db.exportModel({ name: "a/b", version: "1 ?#" })),
        );
        expect(asked[0]?.path).toBe("/ml/export/a%2Fb/1%20%3F%23");
        for (const [name, version] of [
            ["..", "1"],
            ["m", "."],
            ["", "1"],
        ] as const) {
            const error = errorOf(
                await run(
                    layer,
                    withDb((db) => db.exportModel({ name, version })),
                ),
            );
            expect(error).toBeInstanceOf(SurrealEncodeError);
        }
        const streamed = errorOf(
            await run(
                layer,
                withDb((db) =>
                    Stream.runCollect(db.exportModelStream({ name: "..", version: "1" })),
                ),
            ),
        );
        expect(streamed).toBeInstanceOf(SurrealEncodeError);
        expect(asked).toHaveLength(1);
    });

    test("a server without SurrealML refuses it before anything is sent", async () => {
        const { asked, layer } = scripted(
            () => answer(200),
            serverFeatures.filter((feature) => feature !== "surreal-ml"),
        );
        const error = errorOf(
            await run(
                layer,
                withDb((db) => db.exportModel({ name: "m", version: "1" })),
            ),
        );
        expect(error).toBeInstanceOf(SurrealUnsupportedFeatureError);
        expect(asked).toHaveLength(0);
    });

    test("a 4.0.0 server refuses exportModelStream before anything is sent", async () => {
        const asked: Array<EndpointRequest> = [];
        const layer = Surreal.layer({ namespace: Namespace("n"), database: Database("d") }).pipe(
            Layer.provideMerge(
                TestTransport.layer({
                    version: "surrealdb-4.0.0",
                    features: serverFeatures.filter((feature) => supports("4.0.0", feature)),
                    endpoints: (request) =>
                        Effect.sync(() => {
                            asked.push(request);
                            return answer(200, "model");
                        }),
                }),
            ),
        );
        const error = errorOf(
            await run(
                layer,
                withDb((db) =>
                    Stream.runCollect(db.exportModelStream({ name: "m", version: "1" })),
                ),
            ),
        );
        expect(error).toBeInstanceOf(SurrealUnsupportedFeatureError);
        expect(error).toMatchObject({ feature: "surreal-ml", version: "surrealdb-4.0.0" });
        expect(asked).toHaveLength(0);
    });

    test("a status other than 200 fails with SurrealHttpError", async () => {
        const { layer } = scripted(() => answer(404, "no model"));
        const exit = await run(
            layer,
            withDb((db) => db.exportModel({ name: "m", version: "1" })),
        );
        expect({ ...errorOf(exit) }).toEqual({
            ...new SurrealHttpError({ status: 404, body: "no model" }),
        });
    });
});

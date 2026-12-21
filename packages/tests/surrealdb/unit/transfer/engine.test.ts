/**
 * `import`, `export` and `exportStream` over an embedded engine, which has no endpoint: the client
 * hands them to the engine's own `import` and `export`, as 2.2.2's engines did
 * (`packages/node/src-ts/engine.ts:222-262` at 2.2.2), through `Capability.Transfer`. A scripted
 * engine stands for the addon here; `integration/transfer.test.ts` runs them on the real ones.
 */

import { describe, expect, test } from "bun:test";
import {
    Surreal,
    SurrealConnectionUnavailableError,
    SurrealImportError,
    SurrealServerInternalError,
    SurrealTimeoutError,
} from "@surrealdb/effect";
import { CborCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import {
    layer as engineLayer,
    type NativeEngine,
    NativeRejection,
} from "../../../../node/src-ts/embedded/engine.ts";
import * as Facade from "../../../../sdk/src/promise/index.ts";
import { joinBytes } from "../../runtime/suites/bytes.ts";

const codec = new CborCodec({});

/** A scripted engine: what it was handed, and an import of `REJECT` it refuses. */
const scripted = (exported = "DEFINE TABLE a;", importing?: Effect.Effect<void>) => {
    const imported: Array<string> = [];
    const exports: Array<unknown> = [];
    const native: NativeEngine = {
        version: "surrealdb-3.3.4",
        execute: () => Effect.succeed(codec.encode(null)),
        queryStream: () => Effect.never,
        notification: Effect.never,
        import: (text) =>
            Effect.suspend(() => {
                imported.push(text);
                if (text === "REJECT") {
                    return Effect.fail(new NativeRejection({ cause: new Error("Parse error") }));
                }
                return importing ?? Effect.void;
            }),
        export: (options) =>
            Effect.suspend(() => {
                const asked = codec.decode<unknown>(options);
                exports.push(asked);
                // An export of the users stands for one the engine refuses.
                return typeof asked === "object" && asked !== null && "users" in asked
                    ? Effect.fail(
                          new NativeRejection({ cause: new Error("Not enough permissions") }),
                      )
                    : Effect.succeed(exported);
            }),
    };
    const layer = Surreal.layer().pipe(
        Layer.provideMerge(engineLayer(() => Effect.succeed(native))),
    );
    return { imported, exports, layer };
};

describe("import and export over an embedded engine", () => {
    test("an import hands the engine the text of each input, read whole", async () => {
        const engine = scripted();
        await Effect.runPromise(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.import("CREATE a;");
                    yield* db.import(new TextEncoder().encode("CREATE b;"));
                    yield* db.import(new Blob(["CREATE c;"]));
                    yield* db.import(new Blob(["CREATE d;"]).stream());
                }),
                engine.layer,
            ),
        );
        expect(engine.imported).toEqual(["CREATE a;", "CREATE b;", "CREATE c;", "CREATE d;"]);
    });

    test("an import the engine refuses fails with SurrealImportError and the server's error", async () => {
        const engine = scripted();
        const exit = await Effect.runPromise(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    return yield* Effect.exit(db.import("REJECT"));
                }),
                engine.layer,
            ),
        );
        const failure = Exit.findErrorOption(exit);
        expect(failure._tag === "Some" && failure.value instanceof SurrealImportError).toBe(true);
        if (failure._tag === "Some" && failure.value instanceof SurrealImportError) {
            expect(failure.value.failed).toBe(1);
            expect(failure.value.failures[0]).toBeInstanceOf(SurrealServerInternalError);
            expect(failure.value.failures[0]?.message).toBe("Parse error");
        }
    });

    test("an export hands the engine its options by name and answers its text, whole or streamed", async () => {
        const engine = scripted("DEFINE TABLE a;");
        const answers = await Effect.runPromise(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const text = yield* db.export({ tables: ["a"], records: false });
                    const chunks = yield* Stream.runCollect(db.exportStream({ records: true }));
                    return { text, chunks };
                }),
                engine.layer,
            ),
        );
        expect(answers.text).toBe("DEFINE TABLE a;");
        expect(new TextDecoder().decode(joinBytes([...answers.chunks]))).toBe("DEFINE TABLE a;");
        expect(engine.exports).toEqual([{ tables: ["a"], records: false }, { records: true }]);
    });

    test("an export the engine refuses fails with the server's error, whole or streamed", async () => {
        const engine = scripted();
        const failures = await Effect.runPromise(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const whole = yield* Effect.flip(db.export({ users: true }));
                    const streamed = yield* Effect.flip(
                        Stream.runDrain(db.exportStream({ users: true })),
                    );
                    return [whole, streamed];
                }),
                engine.layer,
            ),
        );
        for (const failure of failures) {
            expect(failure).toBeInstanceOf(SurrealServerInternalError);
            expect(failure instanceof SurrealServerInternalError && failure.message).toBe(
                "Not enough permissions",
            );
        }
    });

    test("a limit of withRequestTimeout bounds an import handed to the engine, as sent", async () => {
        const engine = scripted("", Effect.never);
        const exit = await Effect.runPromise(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    return yield* Effect.exit(
                        db.import("CREATE a;").pipe(Surreal.withRequestTimeout("10 millis")),
                    );
                }),
                engine.layer,
            ),
        );
        const failure = Exit.findErrorOption(exit);
        expect(failure._tag === "Some" && failure.value).toEqual(
            new SurrealTimeoutError({ sent: true }),
        );
        expect(engine.imported).toEqual(["CREATE a;"]);
    });

    test("after the layer closes, an import fails at once, unhanded", async () => {
        const engine = scripted();
        const exit = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    return yield* Layer.build(engine.layer);
                }),
            ).pipe(
                Effect.flatMap((context) =>
                    Effect.exit(
                        Effect.provide(
                            Effect.gen(function* () {
                                const db = yield* Surreal;
                                return yield* db.import("CREATE a;");
                            }),
                            context,
                        ),
                    ),
                ),
            ),
        );
        const failure = Exit.findErrorOption(exit);
        expect(
            failure._tag === "Some" && failure.value instanceof SurrealConnectionUnavailableError,
        ).toBe(true);
        expect(engine.imported).toEqual([]);
    });

    test("an input stream that fails as it is read fails the import unhanded, at input", async () => {
        const engine = scripted();
        const broken = new ReadableStream<Uint8Array>({
            pull(controller) {
                controller.error(new Error("disk gone"));
            },
        });
        const exit = await Effect.runPromise(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    return yield* Effect.exit(db.import(broken));
                }),
                engine.layer,
            ),
        );
        const failure = Exit.findErrorOption(exit);
        expect(failure._tag === "Some" && failure.value._tag).toBe("SurrealEncodeError");
        expect(failure._tag === "Some" && "path" in failure.value && failure.value.path).toBe(
            "input",
        );
        expect(engine.imported).toEqual([]);
    });

    test("an engine reports no progress, as 2.2.2's engines reported none", async () => {
        const engine = scripted();
        const events: Array<unknown> = [];
        await Effect.runPromise(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.import("CREATE a;", { progress: (told) => events.push(told) });
                    yield* db.export({ progress: (told) => events.push(told) });
                }),
                engine.layer,
            ),
        );
        expect(events).toEqual([]);
        expect(engine.imported).toEqual(["CREATE a;"]);
    });

    test("the facade's import and export reach the engine's own functions", async () => {
        const engine = scripted("DEFINE TABLE b;");
        await using db = await Facade.SurrealClient.connect(engine.layer);
        await db.import("CREATE a;");
        const text = await db.export({ tables: true });
        await expect(db.import("REJECT")).rejects.toBeInstanceOf(SurrealImportError);
        expect(engine.imported).toEqual(["CREATE a;", "REJECT"]);
        expect(text).toBe("DEFINE TABLE b;");
        expect(engine.exports).toEqual([{ tables: true }]);
    });
});

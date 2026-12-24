/**
 * The interruption and the limit of each of the three transfers, `import`, `export` and
 * `exportModel`, in the core and through the Promise facade: interrupting one, or its `signal`,
 * aborts its request; only `withRequestTimeout`, or the facade's `requestTimeout`, bounds it, and
 * the client's own request timeout does not.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { SurrealTimeoutError, SurrealUsageError } from "../../../../sdk/src/errors.ts";
import * as Facade from "../../../../sdk/src/promise/index.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import * as TestTransport from "../../../../sdk/src/testing/TestTransport.ts";
import type { EndpointAnswer, EndpointRequest } from "../../../../sdk/src/transport/Transport.ts";
import * as Transport from "../../../../sdk/src/transport/Transport.ts";

const cbor = new CborCodec({});

/** Each operation, as an effect on the client, and the answer that completes it. */
type Operation = (
    db: Surreal["Service"],
) => Effect.Effect<unknown, unknown, Capability.Endpoints | Capability.Transfer>;

const operations: { readonly [name: string]: Operation } = {
    import: (db) => db.import("OPTION IMPORT;"),
    export: (db) => db.export({ tables: true }),
    exportModel: (db) => db.exportModel({ name: "m", version: "1" }),
    exportStream: (db) => Stream.runDrain(db.exportStream({ tables: true })),
    exportModelStream: (db) => Stream.runDrain(db.exportModelStream({ name: "m", version: "1" })),
};

const completed: EndpointAnswer = { status: 200, contentType: null, body: cbor.encode([]) };

/** The client whose limit is two seconds, over endpoints that answer after a minute. */
const slow = (requestTimeout?: "2 seconds") =>
    Surreal.layer(requestTimeout === undefined ? {} : { requestTimeout }).pipe(
        Layer.provideMerge(
            TestTransport.layer({
                ...(requestTimeout === undefined ? {} : { requestTimeout }),
                endpoints: () => Effect.as(Effect.sleep("1 minute"), completed),
            }),
        ),
    );

const settle = Effect.gen(function* () {
    for (let turn = 0; turn < 16; turn++) yield* Effect.yieldNow;
});

const errorOf = <A, E>(exit: Exit.Exit<A, E>): E | undefined => {
    if (Exit.isSuccess(exit)) return undefined;
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" ? found.value : undefined;
};

/** Runs `use` on a fork, moves the clock by `advance`, and gives how it ended. */
const after = <A, E>(
    layer: ReturnType<typeof slow>,
    use: (
        db: Surreal["Service"],
    ) => Effect.Effect<A, E, Capability.Endpoints | Capability.Transfer>,
    advance: "5 seconds" | "1 minute",
) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const fiber = yield* Effect.forkChild(Effect.exit(use(db)));
                yield* settle;
                yield* TestClock.adjust(advance);
                return yield* Fiber.join(fiber);
            }),
        ).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
    );

describe("the limits of each transfer, in the core", () => {
    for (const [name, operation] of Object.entries(operations)) {
        test(`${name}: the client's request timeout does not apply`, async () => {
            const exit = await after(slow("2 seconds"), operation, "1 minute");
            expect(Exit.isSuccess(exit)).toBe(true);
        });

        test(`${name}: a limit of withRequestTimeout fails it, sent`, async () => {
            const exit = await after(
                slow(),
                (db) => operation(db).pipe(Surreal.withRequestTimeout("5 seconds")),
                "5 seconds",
            );
            expect(errorOf(exit)).toBeInstanceOf(SurrealTimeoutError);
        });

        test(`${name}: interrupting it ends it, and nothing answers it after`, async () => {
            const exit = await Effect.runPromise(
                Effect.scoped(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const fiber = yield* Effect.forkChild(operation(db));
                        yield* settle;
                        yield* Fiber.interrupt(fiber);
                        return yield* Fiber.await(fiber);
                    }),
                ).pipe(Effect.provide(Layer.merge(slow(), TestClock.layer()))),
            );
            expect(Exit.hasInterrupts(exit)).toBe(true);
        });
    }
});

describe("the limits of each transfer, through SurrealClient", () => {
    /** The facade over endpoints that never answer. */
    const never = Surreal.layer().pipe(
        Layer.provideMerge(TestTransport.layer({ endpoints: () => Effect.never })),
    );
    const names = ["import", "export", "exportModel", "exportStream", "exportModelStream"] as const;
    const call = (
        db: Awaited<ReturnType<typeof connectNever>>,
        name: (typeof names)[number],
        options: Facade.CallOptions,
    ): Promise<unknown> =>
        name === "import"
            ? db.import("OPTION IMPORT;", options)
            : name === "exportStream"
              ? Array.fromAsync(
                    db.exportStream({
                        tables: true,
                        signal: options.signal,
                        requestTimeout: options.requestTimeout,
                    }),
                )
              : name === "exportModelStream"
                ? Array.fromAsync(
                      db.exportModelStream({
                          name: "m",
                          version: "1",
                          signal: options.signal,
                          requestTimeout: options.requestTimeout,
                      }),
                  )
                : name === "export"
                  ? db.export({
                        tables: true,
                        signal: options.signal,
                        requestTimeout: options.requestTimeout,
                    })
                  : db.exportModel({
                        name: "m",
                        version: "1",
                        signal: options.signal,
                        requestTimeout: options.requestTimeout,
                    });
    const connectNever = () => Facade.SurrealClient.connect(never);

    for (const name of names) {
        test(`${name}: its signal rejects it with the signal's reason`, async () => {
            await using db = await connectNever();
            const controller = new AbortController();
            const pending = call(db, name, { signal: controller.signal });
            controller.abort("stop");
            await expect(pending).rejects.toBe("stop");
        });

        test(`${name}: its requestTimeout fails it with SurrealTimeoutError`, async () => {
            await using db = await connectNever();
            await expect(call(db, name, { requestTimeout: 20 })).rejects.toBeInstanceOf(
                SurrealTimeoutError,
            );
        });
    }
});

describe("decision 30: a transfer capability of another connection is refused unsent", () => {
    /** Endpoints of another connection, which count what reaches them. */
    const foreign = () => {
        const asked: Array<EndpointRequest> = [];
        const endpoints: Capability.EndpointsShape = {
            capability: "endpoints",
            connection: Transport.connection(),
            request: (request) =>
                Effect.sync(() => {
                    asked.push(request);
                    return completed;
                }),
            stream: (request) =>
                Stream.fromEffect(
                    Effect.sync(() => {
                        asked.push(request);
                        return new Uint8Array();
                    }),
                ),
        };
        const transfer: Capability.TransferShape = {
            capability: "transfer",
            connection: endpoints.connection,
            via: { kind: "endpoints", endpoints },
        };
        return {
            asked,
            layer: Layer.mergeAll(
                Layer.succeed(Capability.Endpoints, endpoints),
                Layer.succeed(Capability.Transfer, transfer),
            ),
        };
    };

    for (const [name, operation] of Object.entries(operations)) {
        test(`${name}: fails with other-connection, and nothing reaches the other endpoints`, async () => {
            const other = foreign();
            const exit = await Effect.runPromise(
                Effect.scoped(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        return yield* Effect.exit(Effect.provide(operation(db), other.layer));
                    }),
                ).pipe(Effect.provide(Layer.merge(slow(), TestClock.layer()))),
            );
            expect(errorOf(exit)).toEqual(new SurrealUsageError({ reason: "other-connection" }));
            expect(other.asked).toHaveLength(0);
        });
    }
});

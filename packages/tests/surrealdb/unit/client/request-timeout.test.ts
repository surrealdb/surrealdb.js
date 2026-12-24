/**
 * Ruling 2 of the second review: `Surreal.withRequestTimeout(limit)` replaces the configured
 * `requestTimeout` for the calls inside it, as 2.2.2's `requestTimeout()` of a builder did: a
 * longer limit, or `"none"`. `Effect.timeout` still shortens. Behaviour under the clock, so a
 * run-time test on the scripted transport under the test clock, in both places the limit is
 * applied: by the client over a transport that applies none (`Surreal.layer`), and by the
 * transport itself, as the WebSocket and HTTP transports do.
 */
import { describe, expect, test } from "bun:test";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { Namespace } from "../../../../sdk/src/Brand.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import * as TestTransport from "../../../../sdk/src/testing/TestTransport.ts";

const script: TestTransport.Script = {
    query: () => Effect.succeed([{ status: "OK", time: "1ms", result: 1 }]),
};

/** The client with a limit of one second, applied by the client or by the transport. */
const layers = {
    client: Surreal.layer({ requestTimeout: "1 second" }).pipe(
        Layer.provideMerge(TestTransport.layer({ script })),
    ),
    transport: Surreal.layer().pipe(
        Layer.provideMerge(TestTransport.layer({ script, requestTimeout: "1 second" })),
    ),
} as const;

/**
 * Runs `around(query)` against a server that answers after five seconds, moves the clock by
 * `advance`, and gives how the call ended and how many calls reached the transport.
 */
const run = <A, E>(
    by: keyof typeof layers,
    around: (query: Effect.Effect<unknown, unknown>) => Effect.Effect<A, E>,
    advance: Duration.Input,
) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const controls = yield* TestTransport.TestTransport;
                yield* controls.inject(TestTransport.Fault.delay("5 seconds"), {
                    method: "query",
                });
                const fiber = yield* Effect.forkChild(Effect.exit(around(db.query("RETURN 1"))));
                yield* TestClock.adjust(advance);
                const exit = yield* Fiber.join(fiber);
                const queries = (yield* controls.received).filter(
                    (received) => received.call.method === "query",
                );
                return { exit, queries: queries.length };
            }),
        ).pipe(Effect.provide(Layer.merge(layers[by], TestClock.layer()))),
    );

/** The tag of the failure, or `ok`. */
const outcome = (exit: Exit.Exit<unknown, unknown>): string => {
    if (Exit.isSuccess(exit)) return "ok";
    const found = Exit.findErrorOption(exit);
    return found._tag === "None" ? "no error" : String(Reflect.get(Object(found.value), "_tag"));
};

for (const by of ["client", "transport"] as const) {
    describe(`withRequestTimeout, the limit applied by the ${by}`, () => {
        test("the configured limit fails a slow call with SurrealTimeoutError", async () => {
            const { exit } = await run(by, (query) => query, "6 seconds");
            expect(outcome(exit)).toBe("SurrealTimeoutError");
        });

        test("a longer limit lets the slow call answer, sent once", async () => {
            const { exit, queries } = await run(
                by,
                (query) => query.pipe(Surreal.withRequestTimeout("10 seconds")),
                "6 seconds",
            );
            expect(outcome(exit)).toBe("ok");
            expect(queries).toBe(1);
        });

        test("a shorter limit fails it before the configured one would", async () => {
            const { exit } = await run(
                by,
                (query) => query.pipe(Surreal.withRequestTimeout("100 millis")),
                "500 millis",
            );
            expect(outcome(exit)).toBe("SurrealTimeoutError");
        });

        test('"none" waits without limit', async () => {
            const { exit } = await run(
                by,
                (query) => query.pipe(Surreal.withRequestTimeout("none")),
                "1 hours",
            );
            expect(outcome(exit)).toBe("ok");
        });

        test("Effect.timeout inside still shortens it", async () => {
            const { exit } = await run(
                by,
                (query) =>
                    query.pipe(
                        Effect.timeout("2 seconds"),
                        Surreal.withRequestTimeout("10 seconds"),
                    ),
                "6 seconds",
            );
            expect(outcome(exit)).toBe("TimeoutError");
        });

        test("the innermost limit applies", async () => {
            const { exit } = await run(
                by,
                (query) =>
                    query.pipe(
                        Surreal.withRequestTimeout("2 seconds"),
                        Surreal.withRequestTimeout("10 seconds"),
                    ),
                "6 seconds",
            );
            expect(outcome(exit)).toBe("SurrealTimeoutError");
        });
    });
}

describe("withRequestTimeout over the wait for a background start", () => {
    /** How a query ended when the connection opens after five seconds and the clock moves by `advance`. */
    const waiting = (
        around: (query: Effect.Effect<unknown, unknown>) => Effect.Effect<unknown, unknown>,
        advance: Duration.Input,
    ) =>
        Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const controls = yield* TestTransport.TestTransport;
                    const fiber = yield* Effect.forkChild(
                        Effect.exit(around(db.query("RETURN 1"))),
                    );
                    yield* TestClock.adjust("5 seconds");
                    yield* controls.connect;
                    yield* TestClock.adjust(advance);
                    return outcome(yield* Fiber.join(fiber));
                }),
            ).pipe(
                Effect.provide(
                    Layer.merge(
                        Surreal.layer({
                            namespace: Namespace("n"),
                            requestTimeout: "1 second",
                            startup: "background",
                        }).pipe(
                            Layer.provideMerge(
                                TestTransport.layer({ script, startup: "connecting" }),
                            ),
                        ),
                        TestClock.layer(),
                    ),
                ),
            ),
        );

    test("the configured limit fails a call that waits longer for the start", async () => {
        expect(await waiting((query) => query, "1 second")).toBe("SurrealTimeoutError");
    });

    test("a longer limit lets the call wait for the start, and answer", async () => {
        expect(
            await waiting(
                (query) => query.pipe(Surreal.withRequestTimeout("10 seconds")),
                "1 second",
            ),
        ).toBe("ok");
    });
});

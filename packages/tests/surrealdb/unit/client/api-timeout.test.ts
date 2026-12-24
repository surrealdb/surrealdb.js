/**
 * 2.2.2's `ApiPromise#requestTimeout`, in 3.0: `Surreal.withRequestTimeout(limit)` piped to an
 * `api` call replaces the configured `requestTimeout` (ruling 2 of the second review), and the
 * facade's `requestTimeout` option does the same. Behaviour under the clock, on the scripted
 * transport under the test clock, with the limit applied by the client and by the transport.
 */
import { describe, expect, test } from "bun:test";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import * as TestTransport from "../../../../sdk/src/testing/TestTransport.ts";

const script: TestTransport.Script = {
    query: () =>
        Effect.succeed([{ status: "OK", time: "1ms", result: { status: 200, headers: {} } }]),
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
 * Runs `around(api.get("/slow"))` against an endpoint that answers after five seconds, moves the
 * clock by `advance`, and gives how the call ended and how many calls reached the transport.
 */
const run = <A, E>(
    by: keyof typeof layers,
    around: (call: Effect.Effect<unknown, unknown>) => Effect.Effect<A, E>,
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
                const fiber = yield* Effect.forkChild(Effect.exit(around(db.api().get("/slow"))));
                yield* TestClock.adjust("999 millis");
                expect(fiber.pollUnsafe()).toBeUndefined();
                yield* TestClock.adjust(Duration.toMillis(advance) - 999);
                const exit = yield* Fiber.join(fiber);
                const queries = (yield* controls.received).filter(
                    (received) => received.call.method === "query",
                );
                return { exit, queries: queries.length };
            }),
        ).pipe(Effect.provide(Layer.merge(layers[by], TestClock.layer()))),
    );

const outcome = (exit: Exit.Exit<unknown, unknown>): string => {
    if (Exit.isSuccess(exit)) return "ok";
    const found = Exit.findErrorOption(exit);
    return found._tag === "None" ? "no error" : String(Reflect.get(Object(found.value), "_tag"));
};

for (const by of ["client", "transport"] as const) {
    describe(`api with withRequestTimeout, the limit applied by the ${by}`, () => {
        test("the configured limit fails a slow api call with SurrealTimeoutError", async () => {
            const { exit, queries } = await run(by, (call) => call, "1 second");
            expect(queries).toBe(1);
            expect(outcome(exit)).toBe("SurrealTimeoutError");
        });

        test("a longer limit lets the slow api call answer, sent once", async () => {
            const { exit, queries } = await run(
                by,
                (call) => call.pipe(Surreal.withRequestTimeout("10 seconds")),
                "6 seconds",
            );
            expect(outcome(exit)).toBe("ok");
            expect(queries).toBe(1);
        });

        test('"none" lets the slow api call wait without limit', async () => {
            const { exit } = await run(
                by,
                (call) => call.pipe(Surreal.withRequestTimeout("none")),
                "6 seconds",
            );
            expect(outcome(exit)).toBe("ok");
        });
    });
}

/**
 * `Surreal.withRequestTimeout` (ruling 2 of the second review) for a transaction: the batch of
 * `transaction([...])`, and the `begin` of `withTransaction`, under a limit the transport applies
 * itself, as the WebSocket and HTTP transports do. A longer limit, a shorter one and `"none"`
 * each replace the configured one. Under the test clock.
 */
import { describe, expect, test } from "bun:test";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import type * as Capability from "../../../../sdk/src/Capability.ts";
import type { RpcMethod } from "../../../../sdk/src/errors.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import * as TestTransport from "../../../../sdk/src/testing/TestTransport.ts";

const script: TestTransport.Script = {
    query: () =>
        Effect.succeed([
            { status: "OK", time: "1ms", result: null },
            { status: "OK", time: "1ms", result: 1 },
            { status: "OK", time: "1ms", result: null },
        ]),
};

const layer = Surreal.layer().pipe(
    Layer.provideMerge(TestTransport.layer({ script, requestTimeout: "1 second" })),
);

/** How `call` ended when `method` answers after five seconds and the clock moves by `advance`. */
const run = (
    method: RpcMethod,
    call: (db: Surreal["Service"]) => Effect.Effect<unknown, unknown, Capability.Transactions>,
    around: <R>(effect: Effect.Effect<unknown, unknown, R>) => Effect.Effect<unknown, unknown, R>,
    advance: Duration.Input,
) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const controls = yield* TestTransport.TestTransport;
                yield* controls.inject(TestTransport.Fault.delay("5 seconds"), { method });
                const fiber = yield* Effect.forkChild(Effect.exit(around(call(db))));
                yield* TestClock.adjust(advance);
                const exit = yield* Fiber.join(fiber);
                if (Exit.isSuccess(exit)) return "ok";
                const found = Exit.findErrorOption(exit);
                return found._tag === "Some"
                    ? String(Reflect.get(Object(found.value), "_tag"))
                    : "no error";
            }),
        ).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
    );

const cases = {
    "a batch, transaction([...])": {
        method: "query",
        call: (db: Surreal["Service"]) => db.transaction(["RETURN 1"]),
    },
    "withTransaction's begin": {
        method: "begin",
        call: (db: Surreal["Service"]) => db.withTransaction(() => Effect.void),
    },
} as const;

for (const [name, { method, call }] of Object.entries(cases)) {
    describe(`withRequestTimeout for ${name}`, () => {
        test("the configured limit fails it", async () => {
            expect(await run(method, call, (effect) => effect, "6 seconds")).toBe(
                "SurrealTimeoutError",
            );
        });

        test("a longer limit lets it answer", async () => {
            expect(
                await run(
                    method,
                    call,
                    (effect) => effect.pipe(Surreal.withRequestTimeout("10 seconds")),
                    "6 seconds",
                ),
            ).toBe("ok");
        });

        test("a shorter limit fails it before the configured one would", async () => {
            expect(
                await run(
                    method,
                    call,
                    (effect) => effect.pipe(Surreal.withRequestTimeout("100 millis")),
                    "500 millis",
                ),
            ).toBe("SurrealTimeoutError");
        });

        test('"none" lets it answer', async () => {
            expect(
                await run(
                    method,
                    call,
                    (effect) => effect.pipe(Surreal.withRequestTimeout("none")),
                    "1 hours",
                ),
            ).toBe("ok");
        });
    });
}

/**
 * `TransactionOptions.requestTimeout`, removed: the client's `requestTimeout` covers each call
 * of `withTransaction`, and `Surreal.withRequestTimeout` around a plain call of the transaction
 * replaces it for that call, as the row says. Under the test clock, against a server that answers
 * a query after five seconds, with a configured limit of one second.
 */
import { describe, expect, test } from "bun:test";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import * as TestTransport from "../../../../sdk/src/testing/TestTransport.ts";

const script: TestTransport.Script = {
    query: () => Effect.succeed([{ status: "OK", time: "1ms", result: 1 }]),
};

const layer = Surreal.layer({ requestTimeout: "1 second" }).pipe(
    Layer.provideMerge(TestTransport.layer({ script })),
);

/** How a transaction whose body makes one query, under `limit` when one is given, ended. */
const transactionWith = (limit: Duration.Input | undefined, advance: Duration.Input) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const controls = yield* TestTransport.TestTransport;
                yield* controls.inject(TestTransport.Fault.delay("5 seconds"), {
                    method: "query",
                });
                const fiber = yield* Effect.forkChild(
                    Effect.exit(
                        db.withTransaction((tx) =>
                            limit === undefined
                                ? tx.query("RETURN 1")
                                : tx.query("RETURN 1").pipe(Surreal.withRequestTimeout(limit)),
                        ),
                    ),
                );
                yield* TestClock.adjust(advance);
                const exit = yield* Fiber.join(fiber);
                const methods = (yield* controls.received).map((received) => received.call.method);
                return { exit, methods };
            }),
        ).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
    );

const tagOf = (exit: Exit.Exit<unknown, unknown>): string => {
    if (Exit.isSuccess(exit)) return "ok";
    const found = Exit.findErrorOption(exit);
    return found._tag === "None" ? "no error" : String(Reflect.get(Object(found.value), "_tag"));
};

describe("the request timeout inside withTransaction", () => {
    test("the configured limit fails a slow call of the body, and the transaction is cancelled", async () => {
        const { exit, methods } = await transactionWith(undefined, "6 seconds");
        expect(tagOf(exit)).toBe("SurrealTimeoutError");
        expect(methods).not.toContain("commit");
    });

    test("withRequestTimeout around a call of the body replaces the limit for it", async () => {
        const { exit, methods } = await transactionWith("10 seconds", "6 seconds");
        expect(tagOf(exit)).toBe("ok");
        expect(methods).toContain("commit");
    });
});

/**
 * Ported from `packages/tests/surrealdb/unit/abort/query.test.ts` of 2.2.2, its "query signals"
 * section, each case by its 2.x name. 2.2.2 abandoned a query by an `AbortSignal`; 3.0 by
 * interruption (decision 20): a signal is a fiber's interruption, several signals are several
 * interrupters or deadlines, of which the first to end the call decides, and an engine is told by
 * the interruption of its call. Under the test clock, on the test transport.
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

/** A server that answers a query after `wait`, and notes each query it was given and dropped. */
const serverOf = (wait: Duration.Input) => {
    const seen = { given: 0, dropped: 0 };
    const script: TestTransport.Script = {
        query: () =>
            Effect.onInterrupt(
                Effect.andThen(
                    Effect.sync(() => {
                        seen.given += 1;
                    }),
                    Effect.as(Effect.sleep(wait), [{ status: "OK", time: "1ms", result: 1 }]),
                ),
                () =>
                    Effect.sync(() => {
                        seen.dropped += 1;
                    }),
            ),
    };
    const layer = Layer.merge(
        Surreal.layer().pipe(Layer.provideMerge(TestTransport.layer({ script }))),
        TestClock.layer(),
    );
    return { seen, layer };
};

const run = <A, E>(
    wait: Duration.Input,
    body: (db: Surreal["Service"]) => Effect.Effect<A, E, TestTransport.TestTransport>,
) => {
    const { seen, layer } = serverOf(wait);
    return Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const value = yield* body(db);
                const queries = (yield* (yield* TestTransport.TestTransport).received).filter(
                    (received) => received.call.method === "query",
                );
                return { value, seen, sent: queries.length };
            }),
        ).pipe(Effect.provide(layer)),
    );
};

describe("query signals (2.x unit/abort/query.test.ts)", () => {
    test("a signal which has aborted already rejects with the reason and sends nothing", async () => {
        const { value, sent } = await run("1 second", (db) =>
            Effect.gen(function* () {
                // Interrupted before it ran: the query never starts.
                const fiber = yield* Effect.forkChild(db.query("RETURN 1"), {
                    startImmediately: false,
                });
                yield* Fiber.interrupt(fiber);
                return yield* Fiber.await(fiber);
            }),
        );
        expect(Exit.hasInterrupts(value)).toBe(true);
        expect(sent).toBe(0);
    });

    test("a query which is not aborted is answered as before, and is handed the signal", async () => {
        const { value, sent } = await run("0 millis", (db) => db.query("RETURN 1"));
        expect(value).toEqual([1]);
        expect(sent).toBe(1);
    });

    test("a query with no signal is handed none", async () => {
        // There is no signal to hand: a call that is not interrupted runs to its answer.
        const { value, seen } = await run("1 second", (db) =>
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(db.query("RETURN 1"));
                yield* TestClock.adjust("1 second");
                return yield* Fiber.join(fiber);
            }),
        );
        expect(value).toEqual([1]);
        expect(seen.dropped).toBe(0);
    });

    test("the engine is told when the signal aborts", async () => {
        const { value, seen } = await run("1 minute", (db) =>
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(db.query("RETURN 1"));
                yield* TestClock.adjust("10 millis");
                yield* Fiber.interrupt(fiber);
                return yield* Fiber.await(fiber);
            }),
        );
        expect(Exit.hasInterrupts(value)).toBe(true);
        expect(seen).toEqual({ given: 1, dropped: 1 });
    });

    test("several signals are combined, and the first to abort is the reason", async () => {
        const { value } = await run("1 minute", (db) =>
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(
                    Effect.exit(
                        db
                            .query("RETURN 1")
                            .pipe(Effect.timeout("30 seconds"), Effect.timeout("2 seconds")),
                    ),
                );
                yield* TestClock.adjust("2 seconds");
                return yield* Fiber.join(fiber);
            }),
        );
        const found = Exit.findErrorOption(value);
        expect(found._tag === "Some" ? Reflect.get(Object(found.value), "_tag") : "none").toBe(
            "TimeoutError",
        );
    });

    test("one query's signal does not affect another", async () => {
        const { value, seen } = await run("1 second", (db) =>
            Effect.gen(function* () {
                const first = yield* Effect.forkChild(db.query("RETURN 1"));
                const second = yield* Effect.forkChild(db.query("RETURN 2"));
                yield* TestClock.adjust("10 millis");
                yield* Fiber.interrupt(first);
                yield* TestClock.adjust("1 second");
                return yield* Fiber.join(second);
            }),
        );
        expect(value).toEqual([1]);
        expect(seen).toEqual({ given: 2, dropped: 1 });
    });

    test("the query is sent once however it is configured", async () => {
        const { sent } = await run("0 millis", (db) =>
            db
                .query("RETURN 1")
                .pipe(Surreal.withRequestTimeout("5 seconds"), Effect.timeout("1 minute")),
        );
        expect(sent).toBe(1);
    });
});

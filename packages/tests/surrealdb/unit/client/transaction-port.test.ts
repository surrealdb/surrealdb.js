/**
 * The 2.x unit tests of `transaction([...])`, ported: `packages/tests/surrealdb/unit/transaction.test.ts`
 * and `unit/abort/transaction.test.ts`. What they asserted that `transaction-batch.test.ts`
 * already covers is not repeated, and what a type now proves is in `typecheck/client/transaction.ts`.
 * An `AbortSignal` is an interruption of the effect (decision 9), so the tests of signals are
 * tests of interruption here. `v3/PARITY.md` says what became of the rest.
 */
import { describe, expect, test } from "bun:test";
import { Effect, Exit, Fiber, Schedule } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { BoundQuery } from "../../../../sdk/src/BoundQuery.ts";
import {
    SurrealCallTerminatedError,
    SurrealConnectionUnavailableError,
} from "../../../../sdk/src/errors.ts";
import { transactionOn } from "../../../../sdk/src/Transaction.ts";
import {
    failed,
    failureOf,
    ok,
    type ScriptedTransport,
    scriptedTransport,
    successOf,
} from "./tx-live-fakes.ts";

/** The batch of a session that admits every call, on a scripted transport. */
const batchOn = (transport: ScriptedTransport) =>
    transactionOn({ transport: transport.shape, session: undefined, admit: Effect.void });
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.exit(effect));
const conflict = [
    ok(null),
    failed("Query", "NotExecuted"),
    failed("Query", "TransactionConflict", "conflict"),
];

describe("what the batch answers", () => {
    test("each result is kept as the server gave it", async () => {
        const value = { nested: [1, { two: 2 }] };
        const transport = scriptedTransport(() => Effect.succeed([ok(null), ok(value), ok(null)]));
        const exit = await run(batchOn(transport)(["RETURN 1"]));
        expect(successOf(exit)?.[0]).toBe(value);
    });

    test("the queries' own text and bindings are sent together, once", async () => {
        const transport = scriptedTransport(() =>
            Effect.succeed([ok(null), ok(1), ok(2), ok(null)]),
        );
        await run(
            batchOn(transport)([new BoundQuery("$a", { a: 1 }), new BoundQuery("$b", { b: 2 })]),
        );
        expect(transport.calls).toHaveLength(1);
        expect(transport.calls[0]?.params[1]).toStrictEqual({ a: 1, b: 2 });
    });
});

describe("a failure of the request itself", () => {
    test("is the failure, as the transport gave it", async () => {
        const unavailable = new SurrealConnectionUnavailableError({ reason: "closed" });
        const transport = scriptedTransport(() => Effect.fail(unavailable));
        const exit = await run(batchOn(transport)(["RETURN 1"]));
        expect(failureOf(exit)).toBe(unavailable);
    });

    test("is not repeated, whatever the schedule: only a conflict is", async () => {
        const terminated = new SurrealCallTerminatedError({
            method: "query",
            reason: "disconnected",
        });
        const transport = scriptedTransport(() => Effect.fail(terminated));
        const exit = await run(
            batchOn(transport)(["RETURN 1"], { retryConflicts: Schedule.recurs(5) }),
        );
        expect(failureOf(exit)).toBe(terminated);
        expect(transport.calls).toHaveLength(1);
    });
});

describe("an interrupted batch (2.2.2's signal)", () => {
    test("stops waiting, sent once and never again", async () => {
        const transport = scriptedTransport(() => Effect.never);
        const exit = await Effect.runPromise(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(batchOn(transport)(["RETURN 1"]), {
                    startImmediately: true,
                });
                while (transport.calls.length === 0) yield* Effect.yieldNow;
                yield* Fiber.interrupt(fiber);
                return yield* Fiber.await(fiber);
            }),
        );
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(transport.calls).toHaveLength(1);
    });

    test("interrupted before it runs sends nothing", async () => {
        const transport = scriptedTransport(() => Effect.succeed([ok(null), ok(1), ok(null)]));
        const exit = await Effect.runPromise(
            Effect.exit(Effect.andThen(Effect.interrupt, batchOn(transport)(["RETURN 1"]))),
        );
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(transport.calls).toHaveLength(0);
    });

    test("interrupted while it waits to be repeated is not repeated, under a test clock", async () => {
        const transport = scriptedTransport(() => Effect.succeed(conflict));
        await Effect.runPromise(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(
                    batchOn(transport)(["RETURN 1"], {
                        retryConflicts: Schedule.spaced("1 second"),
                    }),
                    { startImmediately: true },
                );
                while (transport.calls.length === 0) yield* Effect.yieldNow;
                yield* Fiber.interrupt(fiber);
                yield* TestClock.adjust("10 seconds");
            }).pipe(Effect.provide(TestClock.layer())),
        );
        expect(transport.calls).toHaveLength(1);
    });

    test("each attempt is the whole batch, sent again as it was, and the schedule's wait is between them", async () => {
        let attempts = 0;
        const transport = scriptedTransport(() =>
            Effect.sync(() => {
                attempts += 1;
                return attempts < 3 ? conflict : [ok(null), ok("done"), ok(null)];
            }),
        );
        const exit = await Effect.runPromise(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(
                    batchOn(transport)([new BoundQuery("RETURN $n", { n: 1 })], {
                        retryConflicts: Schedule.spaced("1 second"),
                    }),
                    { startImmediately: true },
                );
                while (transport.calls.length === 0) yield* Effect.yieldNow;
                yield* TestClock.adjust("999 millis");
                expect(transport.calls).toHaveLength(1);
                yield* TestClock.adjust("1 millis");
                yield* TestClock.adjust("1 second");
                return yield* Fiber.await(fiber);
            }).pipe(Effect.provide(TestClock.layer())),
        );
        expect(successOf(exit)).toStrictEqual(["done"]);
        expect(transport.calls).toHaveLength(3);
        const [first, ...again] = transport.calls.map((call) => call.params);
        for (const each of again) expect(each).toStrictEqual(first);
    });
});

/**
 * 2.2.2's `packages/tests/surrealdb/unit/retry.test.ts`, ported to `retryingConflicts`, which
 * repeats a conflict of a unit the SDK made atomic by an Effect `Schedule` (decision 37). Each
 * case of the 2.x file is here, or is named below with what replaced it:
 *
 * - "isRetryableConflict is exported from the package root": `isTransactionConflict` from
 *   `surrealdb`, below.
 * - The five cases of `isRetryableConflict` (the structured detail, other query errors, a conflict
 *   only in the message, other server errors, other values): `errors.test.ts`,
 *   "isTransactionConflict".
 * - `RetryContext.mergeOptions` (off by default, `true`, an object, a base) and "RetryContext
 *   reflects merged options": there are no merged options. A schedule is given or not, and
 *   `true` does not compile (`typecheck/client/transaction.ts`, `retryShorthand`).
 * - "allowed respects the attempt limit", "disabled context is never allowed": the schedule's
 *   own, below as "after the schedule gives up".
 * - "honors a custom retryable predicate": a predicate of any error does not compile
 *   (`retryPredicate`); which conflicts are the unit's own is `ours`, below.
 * - The five cases with a signal: an interruption, below, under a test clock.
 */
import { describe, expect, test } from "bun:test";
import { Effect, Exit, Fiber, Schedule } from "effect";
import * as TestClock from "effect/testing/TestClock";
import {
    isTransactionConflict as fromTheEntry,
    SurrealQueryError,
    SurrealValidationError,
} from "surrealdb";
import { isTransactionConflict } from "../../../../sdk/src/errors.ts";
import { retryingConflicts } from "../../../../sdk/src/Transaction.ts";
import { failureOf } from "./tx-live-fakes.ts";

const conflict = () =>
    new SurrealQueryError({
        code: -32000,
        message: "Transaction conflict",
        details: { kind: "TransactionConflict" },
        statement: undefined,
    });
const invalid = new SurrealValidationError({
    code: -32000,
    message: "nope",
    details: undefined,
    statement: undefined,
});

/** An attempt that fails with `failures` in turn, then answers `"ok"`, counting its runs. */
const attempts = (failures: ReadonlyArray<SurrealQueryError | SurrealValidationError>) => {
    const count = { runs: 0 };
    const attempt = Effect.suspend(() => {
        const failure = failures[count.runs];
        count.runs += 1;
        return failure === undefined ? Effect.succeed("ok") : Effect.fail(failure);
    });
    return { count, attempt };
};

test("isTransactionConflict is exported from the entry, and is the one of errors.ts", () => {
    expect(fromTheEntry).toBe(isTransactionConflict);
});

describe("retryingConflicts, the cases of RetryContext.run", () => {
    test("runs once when no schedule is given", async () => {
        const { count, attempt } = attempts([conflict()]);
        const exit = await Effect.runPromise(Effect.exit(retryingConflicts(attempt, undefined)));
        expect(isTransactionConflict(failureOf(exit))).toBe(true);
        expect(count.runs).toBe(1);
    });

    test("repeats conflicts until one attempt succeeds", async () => {
        const { count, attempt } = attempts([conflict(), conflict()]);
        const exit = await Effect.runPromise(
            Effect.exit(retryingConflicts(attempt, Schedule.recurs(5))),
        );
        expect(exit).toStrictEqual(Exit.succeed("ok"));
        expect(count.runs).toBe(3);
    });

    test("does not repeat what is not a conflict, and fails with it as it is", async () => {
        const { count, attempt } = attempts([invalid]);
        const exit = await Effect.runPromise(
            Effect.exit(retryingConflicts(attempt, Schedule.forever)),
        );
        expect(failureOf(exit)).toBe(invalid);
        expect(count.runs).toBe(1);
    });

    test("after the schedule gives up, the last conflict is the failure: the first and two more", async () => {
        const last = conflict();
        const { count, attempt } = attempts([conflict(), conflict(), last, conflict()]);
        const exit = await Effect.runPromise(
            Effect.exit(retryingConflicts(attempt, Schedule.recurs(2))),
        );
        expect(failureOf(exit)).toBe(last);
        expect(count.runs).toBe(3);
    });

    test("a conflict that ours does not claim is not repeated", async () => {
        const { count, attempt } = attempts([conflict()]);
        const exit = await Effect.runPromise(
            Effect.exit(retryingConflicts(attempt, Schedule.forever, () => false)),
        );
        expect(isTransactionConflict(failureOf(exit))).toBe(true);
        expect(count.runs).toBe(1);
    });
});

describe("retryingConflicts, the cases of RetryContext with a signal, as an interruption", () => {
    const slow = Schedule.spaced("5 seconds");

    test("a wait between attempts is cut short by an interruption, and nothing runs again", async () => {
        const { count, attempt } = attempts([conflict(), conflict()]);
        const exit = await Effect.runPromise(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(retryingConflicts(attempt, slow));
                yield* TestClock.adjust("1 second");
                yield* Fiber.interrupt(fiber);
                return yield* Fiber.await(fiber);
            }).pipe(Effect.provide(TestClock.layer())),
        );
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(count.runs).toBe(1);
    });

    test("an interruption during an attempt stops it being repeated at all", async () => {
        let runs = 0;
        // The attempt is interrupted while it runs, as a signal that aborted during it was.
        const attempt = Effect.suspend(() => {
            runs += 1;
            return Effect.andThen(Effect.interrupt, Effect.fail(conflict()));
        });
        const exit = await Effect.runPromise(Effect.exit(retryingConflicts(attempt, slow)));
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(runs).toBe(1);
    });

    test("an interruption before it starts runs no attempt", async () => {
        const { count, attempt } = attempts([conflict()]);
        const exit = await Effect.runPromise(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(retryingConflicts(attempt, slow), {
                    startImmediately: false,
                });
                yield* Fiber.interrupt(fiber);
                return yield* Fiber.await(fiber);
            }),
        );
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(count.runs).toBe(0);
    });

    test("an error that is not repeated is the failure as it is, interrupted or not", async () => {
        const { attempt } = attempts([invalid]);
        const exit = await Effect.runPromise(Effect.exit(retryingConflicts(attempt, slow)));
        expect(failureOf(exit)).toBe(invalid);
    });
});

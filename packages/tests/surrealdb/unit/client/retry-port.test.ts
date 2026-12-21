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
 *
 * Beyond the 2.x file: a failure that has the server's conflict behind it, as a call whose
 * statement's `classify` gave the conflict another error, is repeated as the conflict is.
 */
import { describe, expect, test } from "bun:test";
import {
    isTransactionConflict as fromTheEntry,
    SurrealQueryError,
    SurrealValidationError,
} from "@surrealdb/effect";
import { Effect, Exit, Fiber, Schedule } from "effect";
import * as TestClock from "effect/testing/TestClock";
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

describe("retryingConflicts, a failure with the server's conflict behind it", () => {
    /** What a statement's `classify` makes of a server failure: an error of the caller's own. */
    class Refused {
        readonly _tag = "Refused";
        constructor(readonly conflict: SurrealQueryError | undefined) {}
    }
    const behind = (failure: unknown) =>
        failure instanceof Refused &&
        failure.conflict !== undefined &&
        isTransactionConflict(failure.conflict)
            ? failure.conflict
            : undefined;

    /** An attempt that fails with `failures` in turn, then answers `"ok"`, counting its runs. */
    const failing = (failures: ReadonlyArray<Refused | SurrealQueryError>) => {
        const count = { runs: 0 };
        const attempt = Effect.suspend(() => {
            const failure = failures[count.runs];
            count.runs += 1;
            return failure === undefined ? Effect.succeed("ok") : Effect.fail(failure);
        });
        return { count, attempt };
    };

    test("is repeated as its conflict is, and the schedule is given the conflict", async () => {
        const first = new Refused(conflict());
        const second = new Refused(conflict());
        const { count, attempt } = failing([first, second]);
        const inputs: Array<unknown> = [];
        const schedule = Schedule.recurs(5).pipe(
            Schedule.while(({ input }: Schedule.Metadata<number, unknown>) => {
                inputs.push(input);
                return true;
            }),
        );
        const exit = await Effect.runPromise(
            Effect.exit(retryingConflicts(attempt, schedule, () => true, behind)),
        );
        expect(exit).toStrictEqual(Exit.succeed("ok"));
        expect(count.runs).toBe(3);
        expect(inputs).toHaveLength(2);
        expect(inputs[0]).toBe(first.conflict);
        expect(inputs[1]).toBe(second.conflict);
    });

    test("after the schedule gives up, the last attempt's own failure is the failure, not the conflict behind it", async () => {
        const last = new Refused(conflict());
        const { count, attempt } = failing([
            new Refused(conflict()),
            new Refused(conflict()),
            last,
            new Refused(conflict()),
        ]);
        const exit = await Effect.runPromise(
            Effect.exit(retryingConflicts(attempt, Schedule.recurs(2), () => true, behind)),
        );
        expect(failureOf(exit)).toBe(last);
        expect(count.runs).toBe(3);
    });

    test("a failure with no conflict behind it is not repeated, and by default none has one", async () => {
        const plain = new Refused(undefined);
        const none = failing([plain]);
        const exit = await Effect.runPromise(
            Effect.exit(retryingConflicts(none.attempt, Schedule.forever, () => true, behind)),
        );
        expect(failureOf(exit)).toBe(plain);
        expect(none.count.runs).toBe(1);
        const unread = new Refused(conflict());
        const byDefault = failing([unread]);
        const second = await Effect.runPromise(
            Effect.exit(retryingConflicts(byDefault.attempt, Schedule.forever)),
        );
        expect(failureOf(second)).toBe(unread);
        expect(byDefault.count.runs).toBe(1);
    });

    test("each attempt's failure is its own: a conflict after one behind a failure is the failure, and the reverse", async () => {
        const lastConflict = conflict();
        const conflictLast = failing([new Refused(conflict()), lastConflict]);
        const first = await Effect.runPromise(
            Effect.exit(
                retryingConflicts(conflictLast.attempt, Schedule.recurs(1), () => true, behind),
            ),
        );
        expect(failureOf(first)).toBe(lastConflict);
        expect(conflictLast.count.runs).toBe(2);
        const lastRefused = new Refused(conflict());
        const refusedLast = failing([conflict(), lastRefused]);
        const second = await Effect.runPromise(
            Effect.exit(
                retryingConflicts(refusedLast.attempt, Schedule.recurs(1), () => true, behind),
            ),
        );
        expect(failureOf(second)).toBe(lastRefused);
        expect(refusedLast.count.runs).toBe(2);
    });

    test("a conflict that ours does not claim is not looked behind", async () => {
        const unclaimed = conflict();
        const { count, attempt } = failing([unclaimed]);
        const exit = await Effect.runPromise(
            Effect.exit(
                retryingConflicts(
                    attempt,
                    Schedule.forever,
                    () => false,
                    () => behind(new Refused(conflict())),
                ),
            ),
        );
        expect(failureOf(exit)).toBe(unclaimed);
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

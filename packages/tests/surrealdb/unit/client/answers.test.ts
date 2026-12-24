/**
 * The one reader of a query's answer, `answers.ts`, ported from 2.2.2's
 * `packages/tests/surrealdb/unit/root-cause.test.ts` (`sdk/src/internal/root-cause.ts`).
 *
 * The cause of a failed query is the first failure that is not a consequence of another, and the
 * first failure when all are. A consequence is told by the kind of the server's detail,
 * `NotExecuted` or `Cancelled`, and by its message only for an error with no kind and no details,
 * as a 2.x server sends, by the one pattern 2.2.2 used (decision 25). A property test checks the
 * rule over any answer.
 */
import { describe, expect, test } from "bun:test";
import { Duration } from "@surrealdb/sqon";
import { Effect, Exit } from "effect";
import fc from "fast-check";
import { causeOf, readAnswers, resultsOf, single } from "../../../../sdk/src/answers.ts";
import {
    SurrealProtocolError,
    SurrealQueryError,
    SurrealThrownError,
} from "../../../../sdk/src/errors.ts";
import { failed, failureOf, ok } from "./tx-live-fakes.ts";

const read = (raw: unknown) => Effect.runSync(readAnswers(raw));
const causeIn = (raw: unknown) => causeOf(read(raw));

/** What a 3.x server reports for the statements a failure did not let run. */
const notExecuted = failed("Query", "NotExecuted", "not executed due to a failed transaction");
const cancelled = failed("Query", "Cancelled", "not executed due to a cancelled transaction");
const aborted = failed("Query", "NotExecuted", "Cannot COMMIT: aborted due to a prior error");

describe("reading an answer", () => {
    test("one entry for each statement: its result, or the server's failure naming it", () => {
        const answers = read([ok(1), failed("Thrown", undefined, "no")]);
        expect(answers[0]).toStrictEqual({
            ok: true,
            value: 1,
            stats: {
                recordsReceived: -1,
                bytesReceived: -1,
                recordsScanned: -1,
                bytesScanned: -1,
                duration: Duration.parseFloat("1µs"),
            },
        });
        const second = answers[1];
        expect(second?.ok).toBe(false);
        expect(second?.ok === false && second.error).toBeInstanceOf(SurrealThrownError);
        expect(second?.ok === false && second.error.statement).toBe(1);
    });

    test.each([
        ["not a list", { status: "OK" }],
        ["an entry that is not an object", [1]],
        ["an entry with no status", [{ result: 1 }]],
        ["a status the server does not send", [{ status: "MAYBE", result: 1 }]],
    ])("%s is not an answer a query can have", (_, raw) => {
        const exit = Effect.runSyncExit(readAnswers(raw));
        expect(failureOf(exit)).toBeInstanceOf(SurrealProtocolError);
    });

    test("an answer with no failure gives every result, in order", () => {
        expect(Effect.runSync(resultsOf([ok(1), ok("two"), ok(null)]))).toStrictEqual([
            1,
            "two",
            null,
        ]);
    });

    test("one statement's answer is its result; any other count is unexpected", () => {
        expect(Effect.runSync(single(read([ok(7)])))).toBe(7);
        expect(failureOf(Effect.runSyncExit(single(read([]))))).toBeInstanceOf(
            SurrealProtocolError,
        );
        expect(failureOf(Effect.runSyncExit(single(read([ok(1), ok(2)]))))).toBeInstanceOf(
            SurrealProtocolError,
        );
    });
});

describe("which failure is the cause (2.2.2's isSecondaryError and findRootCause)", () => {
    test("nothing failed: there is no cause", () => {
        expect(causeIn([ok(1), ok(2)])).toBeUndefined();
    });

    test("not the first failure: the statements before it are reported as not executed", () => {
        const cause = causeIn([
            ok(null),
            notExecuted,
            failed("Thrown", undefined, "boom"),
            cancelled,
        ]);
        expect(cause).toBeInstanceOf(SurrealThrownError);
        expect(cause?.statement).toBe(2);
    });

    test("a conflict on the COMMIT, the last failure, is found", () => {
        const cause = causeIn([
            ok(null),
            notExecuted,
            notExecuted,
            failed("Query", "TransactionConflict", "conflict"),
        ]);
        expect(cause).toBeInstanceOf(SurrealQueryError);
        expect(cause instanceof SurrealQueryError && cause.details?.kind).toBe(
            "TransactionConflict",
        );
    });

    test("a failure of the first statement, and of the last, is found", () => {
        expect(causeIn([failed("Thrown", undefined), cancelled, aborted])?.statement).toBe(0);
        expect(causeIn([notExecuted, notExecuted, failed("Thrown", undefined)])?.statement).toBe(2);
    });

    test("when every failure is a consequence, the first is the cause", () => {
        expect(causeIn([ok(null), notExecuted, cancelled])?.statement).toBe(1);
    });

    test("a query that holds no transaction: the first failure is the cause", () => {
        expect(causeIn([failed("Thrown", undefined), failed("Thrown", undefined)])?.statement).toBe(
            0,
        );
    });

    test("an error with no kind and no details is a consequence by 2.2.2's one pattern", () => {
        // A 2.x server sends every failure with no kind and no details; 2.2.2 told a consequence
        // by this message only, and so does 3.0, here only (decision 25).
        const legacy = {
            status: "ERR",
            result: "The query was not executed due to a failed transaction",
            time: "1µs",
        };
        const cancelledLegacy = {
            ...legacy,
            result: "The query was not executed due to a cancelled transaction",
        };
        const cause = {
            status: "ERR",
            result: "Database index `u` already contains 1",
            time: "1µs",
        };
        expect(causeIn([legacy, cause, cancelledLegacy])?.statement).toBe(1);
    });

    test("an error with a kind is never read by its message", () => {
        const withKind = failed(
            "Internal",
            undefined,
            "The query was not executed due to a failed transaction",
        );
        const later = failed("Thrown", undefined, "boom");
        expect(causeIn([withKind, later])?.statement).toBe(0);
    });

    test("a detail of another kind, whatever its message says, is a cause", () => {
        const lookalike = failed(
            "Thrown",
            "Something",
            "The query was not executed due to a failed transaction",
        );
        expect(causeIn([lookalike, failed("Thrown", undefined)])?.statement).toBe(0);
    });

    test("resultsOf fails with the cause, not the first failure", () => {
        const exit = Effect.runSyncExit(
            resultsOf([ok(null), notExecuted, failed("Thrown", undefined, "boom"), aborted]),
        );
        const error = failureOf(exit);
        expect(error).toBeInstanceOf(SurrealThrownError);
        expect(error instanceof SurrealThrownError && error.statement).toBe(2);
    });
});

describe("the rule, over any answer", () => {
    /** One statement's entry: a result, a consequence of another failure, or a failure. */
    const entry = fc.oneof(
        fc.integer().map((n) => ({ kind: "ok" as const, raw: ok(n) })),
        fc
            .constantFrom(notExecuted, cancelled)
            .map((raw) => ({ kind: "consequence" as const, raw })),
        fc.constantFrom("Thrown", "Validation", "NotFound", "AlreadyExists").map((kind) => ({
            kind: "cause" as const,
            raw: failed(kind, undefined),
        })),
    );

    test("the cause is the first failure that is no consequence, else the first failure, else none", () => {
        fc.assert(
            fc.property(fc.array(entry, { maxLength: 12 }), (entries) => {
                const cause = causeIn(entries.map((each) => each.raw));
                const firstCause = entries.findIndex((each) => each.kind === "cause");
                const firstFailure = entries.findIndex((each) => each.kind !== "ok");
                const expected = firstCause >= 0 ? firstCause : firstFailure;
                return expected < 0 ? cause === undefined : cause?.statement === expected;
            }),
        );
    });

    test("resultsOf succeeds exactly when no statement failed, with every result", () => {
        fc.assert(
            fc.property(fc.array(entry, { maxLength: 12 }), (entries) => {
                const exit = Effect.runSyncExit(resultsOf(entries.map((each) => each.raw)));
                const anyFailed = entries.some((each) => each.kind !== "ok");
                return anyFailed
                    ? Exit.isFailure(exit)
                    : Exit.isSuccess(exit) && exit.value.length === entries.length;
            }),
        );
    });
});

describe("the server's time for each statement (ruling 5 of the second review, 2.2.2 QueryStats)", () => {
    const counts = { recordsReceived: -1, bytesReceived: -1, recordsScanned: -1, bytesScanned: -1 };

    test("an answer, kept or failed, carries the time the server reports, and -1 for every count", () => {
        const answers = read([
            { status: "OK", result: 1, time: "152.25µs" },
            { status: "ERR", result: "no", time: "2.5ms", kind: "Thrown" },
        ]);
        expect(answers[0]?.stats).toStrictEqual({
            ...counts,
            duration: Duration.parseFloat("152.25µs"),
        });
        expect(answers[1]?.stats).toStrictEqual({
            ...counts,
            duration: Duration.parseFloat("2.5ms"),
        });
        expect(answers[1]?.stats?.duration.milliseconds).toBe(2n);
    });

    test("an entry with no time, or one that is not a duration, has no stats and is still read", () => {
        const answers = read([
            { status: "OK", result: 1 },
            { status: "OK", result: 2, time: "soon" },
            { status: "OK", result: 3, time: 5 },
        ]);
        expect(answers.map((answer) => (answer.ok ? answer.value : undefined))).toEqual([1, 2, 3]);
        expect(answers.map((answer) => "stats" in answer)).toEqual([false, false, false]);
    });
});

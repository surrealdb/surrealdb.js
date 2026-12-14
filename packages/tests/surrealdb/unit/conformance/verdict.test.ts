/**
 * The conformance gate's verdict: a failure passes only when it is listed for its transport, and
 * a listed failure that passes, or that a full run never ran, fails the gate. A listed failure
 * counts only at its step, in its op and with its message (N20).
 */
import { describe, expect, test } from "bun:test";
import { describeProblem, type ReportedResult, verdictOf } from "../../conformance/verdict.ts";
import { listed, pass, required } from "./results.ts";

const full = [required("known", "ws")];

const fail = (
    scenario: string,
    transport: "ws" | "http",
    message = "step 2 (query): result: expected 1, got 2",
): ReportedResult => ({
    scenario,
    transport,
    outcome: { status: "fail", message },
});
const skip = (scenario: string, transport: "ws" | "http"): ReportedResult => ({
    scenario,
    transport,
    outcome: { status: "skip", reason: "too old" },
});

describe("the conformance gate", () => {
    test("a listed failure on its transport is no problem", () => {
        const verdict = verdictOf([fail("known", "ws"), pass("other", "ws")], listed, [
            ...full,
            required("other", "ws"),
        ]);
        expect(verdict).toEqual({ passed: 1, failedAsExpected: 1, skipped: 0, problems: [] });
    });

    test("a failure that is not listed, or listed for another transport, is a problem", () => {
        const verdict = verdictOf(
            [fail("known", "ws"), fail("known", "http"), fail("new", "ws")],
            listed,
            [...full, required("known", "http"), required("new", "ws")],
        );
        expect(verdict.problems).toEqual([
            {
                _tag: "Unexpected",
                scenario: "known",
                transport: "http",
                message: "step 2 (query): result: expected 1, got 2",
            },
            {
                _tag: "Unexpected",
                scenario: "new",
                transport: "ws",
                message: "step 2 (query): result: expected 1, got 2",
            },
        ]);
    });

    test("a listed failure that passes is a problem, so the list is kept true", () => {
        const verdict = verdictOf([pass("known", "ws")], listed, full);
        expect(verdict.problems).toEqual([
            { _tag: "NowPasses", scenario: "known", transport: "ws" },
        ]);
        expect(
            describeProblem(
                verdict.problems[0] ?? { _tag: "NotRun", scenario: "", transport: "ws" },
            ),
        ).toContain("remove it from conformance/expected.ts");
    });

    test("a listed failure must run, even if the driver reports a skip", () => {
        expect(verdictOf([], listed, full).problems).toEqual([
            { _tag: "NotRun", scenario: "known", transport: "ws" },
        ]);
        expect(verdictOf([skip("known", "ws")], listed, full).problems).toMatchObject([
            { _tag: "Unexpected", scenario: "known", transport: "ws" },
        ]);
    });

    test("a name inherited from Object.prototype is not a listed failure", () => {
        const verdict = verdictOf([fail("toString", "ws")], listed, [required("toString", "ws")]);
        expect(verdict.problems).toEqual([
            {
                _tag: "Unexpected",
                scenario: "toString",
                transport: "ws",
                message: "step 2 (query): result: expected 1, got 2",
            },
        ]);
    });

    test("a listed failure at another step, in another op or with another message is a problem", () => {
        const others = [
            "step 1 (query): result: expected 1, got 2",
            "step 2 (signin): result: expected 1, got 2",
            "step 2 (query): result: expected 1, got 3",
            "step 2 (query): result: expected 1, got 20",
            "ENOENT: no such file or directory, posix_spawn '/nonexistent/surreal'",
        ];
        for (const message of others) {
            const verdict = verdictOf([fail("known", "ws", message)], listed, full);
            expect(verdict.failedAsExpected).toBe(0);
            expect(verdict.problems).toEqual([
                { _tag: "Unexpected", scenario: "known", transport: "ws", message },
            ]);
        }
    });
});

describe("the pinned conformance suite", () => {
    test("rejects a duplicate, unrequested pass, missing pass, changed reason, new skip or stale skip", () => {
        const cases = [required("run", "ws"), required("omit", "http", "too old")];
        const ran = pass("run", "ws");
        const omitted = skip("omit", "http");
        const problems = (...results: ReportedResult[]) => verdictOf(results, {}, cases).problems;
        expect(problems(ran, omitted)).toEqual([]);
        expect(problems(ran, omitted, ran)).toMatchObject([
            { _tag: "Unexpected", scenario: "run" },
        ]);
        expect(problems(ran, omitted, pass("extra", "ws"))).toMatchObject([
            { _tag: "Unexpected", scenario: "extra" },
        ]);
        expect(problems(omitted)).toEqual([{ _tag: "NotRun", scenario: "run", transport: "ws" }]);
        expect(
            problems(ran, { ...omitted, outcome: { status: "skip", reason: "other" } }),
        ).toMatchObject([{ _tag: "Unexpected", scenario: "omit" }]);
        expect(problems(skip("run", "ws"), omitted)).toMatchObject([
            { _tag: "Unexpected", scenario: "run" },
        ]);
        expect(problems(ran, pass("omit", "http"))).toMatchObject([
            { _tag: "Unexpected", scenario: "omit" },
        ]);
    });
});

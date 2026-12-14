/**
 * The conformance gate's verdict: a failure passes only when it is listed for its transport, and
 * a listed failure that passes, or that a full run never ran, fails the gate. A listed failure
 * counts only at its step, in its op and with its message (N20).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requiredCases } from "../../conformance/coverage.ts";
import { describeProblem, type ReportedResult, verdictOf } from "../../conformance/verdict.ts";

const listed = {
    known: {
        transports: ["ws"],
        reason: "not built",
        owed: "PARITY `X`",
        step: 2,
        op: "query",
        message: "result: expected 1, got 2",
    },
} as const;

const required = (scenario: string, transport: "ws" | "http", skip?: string) => ({
    scenario,
    transport,
    skip,
});
const full = [required("known", "ws")];

const pass = (scenario: string, transport: "ws" | "http"): ReportedResult => ({
    scenario,
    transport,
    outcome: { status: "pass" },
});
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

    test("a filtered run, or one on another transport, does not ask for every listed scenario", () => {
        const cases = requiredCases("4.0.2", ["http"], /^ping-without-auth$/);
        expect(cases).toEqual([required("ping-without-auth", "http")]);
        expect(verdictOf([pass("ping-without-auth", "http")], listed, cases).problems).toEqual([]);
        expect(verdictOf([], listed, cases).problems).toEqual([
            { _tag: "NotRun", scenario: "ping-without-auth", transport: "http" },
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
    test("each server has 74 scenarios on both transports and only the sized numbers differ", () => {
        const current = requiredCases("4.0.2", ["ws", "http"]);
        const older = requiredCases("3.3.5", ["ws", "http"]);
        expect(current).toHaveLength(148);
        expect(current.filter((entry) => entry.skip !== undefined)).toHaveLength(57);
        expect(requiredCases("4.0.0", ["ws", "http"])).toEqual(current);
        expect(requiredCases("4.2.0-nightly", ["ws", "http"])).toEqual(current);
        const sized = "query-sized-numbers-widen-over-plain-cbor";
        expect(older).toEqual(
            current.map((entry) =>
                entry.scenario === sized
                    ? required(sized, entry.transport, "needs server 4.0.0, have surrealdb-3.3.5")
                    : entry,
            ),
        );
    });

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

describe("the gate's report", () => {
    test("a report an earlier run left is never judged: a runner that writes none fails", async () => {
        const folder = mkdtempSync(join(tmpdir(), "conformance-report-"));
        const report = join(folder, "report.json");
        try {
            // An earlier run's report, which the gate would pass.
            writeFileSync(
                report,
                JSON.stringify({ adapter: {}, results: [pass("an earlier scenario", "ws")] }),
            );
            // An invalid filter: the runner stops before any scenario and writes no report.
            const gate = Bun.spawn(
                [
                    "bun",
                    "./conformance/run.ts",
                    "--transport",
                    "ws",
                    "--filter",
                    "(",
                    "--report",
                    report,
                ],
                { cwd: join(import.meta.dir, "../.."), stdout: "ignore", stderr: "ignore" },
            );
            expect(await gate.exited).toBe(1);
        } finally {
            rmSync(folder, { recursive: true, force: true });
        }
    }, 30_000);
});

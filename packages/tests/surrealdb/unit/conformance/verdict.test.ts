/**
 * The conformance gate's verdict: a failure passes only when it is listed for its transport, and
 * a listed failure that passes, or that a full run never ran, fails the gate. A listed failure
 * counts only at its step, in its op and with its message (N20).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeProblem, type ReportedResult, verdictOf } from "../../conformance/verdict.ts";

const listed = {
    known: {
        transports: ["ws"],
        reason: "not built",
        owed: "PARITY `X`",
        step: 2,
        op: "query",
        message: "expected 1, got 2",
    },
} as const;

const full = { complete: true, transports: ["ws", "http"] } as const;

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
        const verdict = verdictOf([fail("known", "ws"), pass("other", "ws")], listed, full);
        expect(verdict).toEqual({ passed: 1, failedAsExpected: 1, skipped: 0, problems: [] });
    });

    test("a failure that is not listed, or listed for another transport, is a problem", () => {
        const verdict = verdictOf(
            [fail("known", "ws"), fail("known", "http"), fail("new", "ws")],
            listed,
            full,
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

    test("a listed failure that a full run never ran is a problem; a skip of it is not", () => {
        expect(verdictOf([], listed, full).problems).toEqual([
            { _tag: "NotRun", scenario: "known", transport: "ws" },
        ]);
        expect(verdictOf([skip("known", "ws")], listed, full).problems).toEqual([]);
    });

    test("a filtered run, or one on another transport, does not ask for every listed scenario", () => {
        expect(verdictOf([], listed, { complete: false, transports: ["ws"] }).problems).toEqual([]);
        expect(verdictOf([], listed, { complete: true, transports: ["http"] }).problems).toEqual(
            [],
        );
    });

    test("a name inherited from Object.prototype is not a listed failure", () => {
        const verdict = verdictOf([fail("toString", "ws")], listed, {
            complete: false,
            transports: ["ws"],
        });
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

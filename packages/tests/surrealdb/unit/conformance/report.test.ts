import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requiredCases } from "../../conformance/coverage.ts";
import { verdictOf } from "../../conformance/verdict.ts";
import { listed, pass, required } from "./results.ts";

describe("the pinned conformance suite", () => {
    test("a filtered run, or one on another transport, does not ask for every listed scenario", () => {
        const cases = requiredCases("4.0.2", ["http"], /^ping-without-auth$/);
        expect(cases).toEqual([required("ping-without-auth", "http")]);
        expect(verdictOf([pass("ping-without-auth", "http")], listed, cases).problems).toEqual([]);
        expect(verdictOf([], listed, cases).problems).toEqual([
            { _tag: "NotRun", scenario: "ping-without-auth", transport: "http" },
        ]);
    });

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

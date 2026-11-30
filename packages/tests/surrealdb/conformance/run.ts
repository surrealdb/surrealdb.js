/**
 * The 3.0 conformance gate: `bun run test:conformance`.
 *
 * Runs SurrealDB's conformance scenarios through `driver.ts` with the runner of the installed
 * `@surrealdb/protocol`, then judges the report against `expected.ts`: it passes when every
 * failure is one the list expects, on that transport, and no scenario the list expects to fail
 * passes. So a scenario is left out only with its reason written down, as the 2.x job leaves out
 * its own, and the list cannot outlive the fix.
 *
 * Arguments are passed to the runner: `--transport ws` and `--filter <regex>` narrow the run,
 * and a narrowed run does not ask that every listed scenario ran. `--report <file>` keeps the
 * runner's report: the runner always writes into a folder of this run's own, that file is
 * judged and then copied to `--report`, so a report an earlier run left is never judged, and a
 * runner that writes none fails the gate (N20).
 */
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type ConformanceTransport, expectedFailures } from "./expected.ts";
import { describeProblem, type ReportedResult, verdictOf } from "./verdict.ts";

const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
        transport: { type: "string", default: "ws,http" },
        filter: { type: "string" },
        report: { type: "string" },
    },
});

const transports = values.transport.split(",").flatMap((name): Array<ConformanceTransport> => {
    const trimmed = name.trim();
    return trimmed === "ws" || trimmed === "http" ? [trimmed] : [];
});

const folder = mkdtempSync(join(tmpdir(), "conformance-next-"));
const report = join(folder, "report.json");
const root = join(import.meta.dir, "../../../..");

const runner = Bun.spawn(
    [
        "bun",
        "node_modules/@surrealdb/protocol/conformance/runner/cli.ts",
        "--driver",
        "bun packages/tests/surrealdb/conformance/driver.ts",
        "--transport",
        transports.join(","),
        "--report",
        report,
        ...(values.filter === undefined ? [] : ["--filter", values.filter]),
    ],
    { cwd: root, stdout: "inherit", stderr: "inherit" },
);
await runner.exited;

let results: ReadonlyArray<ReportedResult> | undefined;
try {
    // The report is the runner's JSON, written by this run: `{ adapter, results }`.
    const parsed: { readonly results: ReadonlyArray<ReportedResult> } = JSON.parse(
        readFileSync(report, "utf8"),
    );
    results = parsed.results;
    if (values.report !== undefined) copyFileSync(report, values.report);
} catch (cause) {
    console.error(`the runner wrote no report (exit ${runner.exitCode}):`, cause);
} finally {
    rmSync(folder, { recursive: true, force: true });
}
if (results === undefined) process.exit(1);

const verdict = verdictOf(results, expectedFailures, {
    complete: values.filter === undefined,
    transports,
});

console.log(
    `\nconformance gate: ${verdict.passed} passed, ${verdict.failedAsExpected} failed as conformance/expected.ts says, ${verdict.skipped} skipped`,
);
for (const problem of verdict.problems) console.error(describeProblem(problem));
process.exit(verdict.problems.length === 0 && results.length > 0 ? 0 : 1);

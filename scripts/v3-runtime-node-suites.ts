/**
 * `bun run v3:runtime:node:suites [unit|integration]`: the suites of check 6 of `v3/GOAL.md`
 * under Node, for check 11. The test files are not changed: vitest, at the version pinned here and
 * fetched by `bunx` (no dependency of the workspace), runs them under the `node` on the path,
 * with `bun:test` and `bun` aliased to the adapters of `packages/tests/surrealdb/runtime/suites`.
 * The tests that hold only under Bun are listed there, each with its reason, and skipped.
 *
 * - `unit` (the default): the files of `bun run v3:unit` in `packages/tests/surrealdb`, unit and
 *   fault. Build sqon, the connection machine and the SDK first, as for `v3:unit`.
 * - `integration`: the files of `bun run v3:integration`, against `SURREAL_EXECUTABLE_PATH` or the
 *   `surreal` on the path, which the harness starts.
 *
 * Check 11 asks for Node 22.19: `fnm exec --using=22.19.0 -- bun run v3:runtime:node:suites`.
 * The version used is printed, and the counts: how many tests ran, passed, failed and were skipped.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** The runner, at the one version this check was written against. */
export const vitest = "vitest@4.1.10";

const root = resolve(import.meta.dir, "..");
const suites = join(root, "packages/tests/surrealdb");

export interface Counts {
    readonly total: number;
    readonly passed: number;
    readonly failed: number;
    readonly skipped: number;
}

/** The counts of vitest's JSON report. */
export const countsOf = (report: {
    readonly numTotalTests: number;
    readonly numPassedTests: number;
    readonly numFailedTests: number;
    readonly numPendingTests: number;
    readonly numTodoTests?: number;
}): Counts => ({
    total: report.numTotalTests,
    passed: report.numPassedTests,
    failed: report.numFailedTests,
    skipped: report.numPendingTests + (report.numTodoTests ?? 0),
});

/**
 * Whether a run passed: the runner exited 0 and no test failed. A runner that exits non-zero with
 * no test failed has failed outside any test, a suite whose hook failed or an error thrown
 * between tests, and that is a failure too, said as such.
 */
export const verdictOf = (
    status: number | null,
    counts: Counts,
): { readonly passed: boolean; readonly note?: string } => {
    if (counts.failed > 0) return { passed: false };
    if (status === 0) return { passed: true };
    return {
        passed: false,
        note: "no test failed, and the runner reported a failure outside any test, a failed suite or an unhandled error: see its report above",
    };
};

if (import.meta.main) {
    const set = process.argv[2] ?? "unit";
    if (set !== "unit" && set !== "integration") {
        console.error(`v3:runtime:node:suites  unknown set ${set}: unit or integration`);
        process.exit(2);
    }
    const node = spawnSync("node", ["--version"], { encoding: "utf8" });
    const version = node.stdout.trim();
    if (node.status !== 0 || version === "") {
        console.error("v3:runtime:node:suites  no node on the path");
        process.exit(1);
    }
    if (version !== "v22.19.0") {
        console.log(`v3:runtime:node:suites  node ${version}, not the v22.19.0 check 11 names`);
    }
    const folder = mkdtempSync(join(tmpdir(), "v3-node-suites-"));
    const report = join(folder, "report.json");
    const run = spawnSync(
        "bunx",
        [
            vitest,
            "run",
            "--config",
            "runtime/suites/config.ts",
            "--reporter=default",
            "--reporter=json",
            `--outputFile.json=${report}`,
        ],
        { cwd: suites, stdio: "inherit", env: { ...process.env, V3_SUITES: set } },
    );
    let counts: Counts | undefined;
    try {
        counts = countsOf(JSON.parse(readFileSync(report, "utf8")));
    } catch {
        counts = undefined;
    }
    rmSync(folder, { recursive: true, force: true });
    if (counts === undefined) {
        console.error(`v3:runtime:node:suites  ${set}: the runner wrote no report`);
        process.exit(1);
    }
    console.log(
        `v3:runtime:node:suites  ${set} on node ${version}: ${counts.total} tests, ${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped`,
    );
    const verdict = verdictOf(run.status, counts);
    if (verdict.note !== undefined) console.log(`v3:runtime:node:suites  FAIL  ${verdict.note}`);
    process.exit(verdict.passed ? 0 : 1);
}

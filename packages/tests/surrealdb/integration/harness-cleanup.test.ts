/**
 * No server the harness starts outlives its run: the run passes, fails, or is interrupted, and
 * afterwards every server's process is gone. Two files use the harness in one run, since Bun
 * loads the harness once for both and a hook it registered as it loaded served the first alone.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const alive = (pid: number): boolean => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};

/** Runs the fixture to its end, interrupting it once its server answers if asked to. */
const runFixture = async (ending: "passed" | "failed" | "interrupted") => {
    const folder = mkdtempSync(join(tmpdir(), "harness-cleanup-"));
    const pidFile = join(folder, "pid");
    try {
        const fixtures = ["a", "b"].map(
            (each) => `./integration/harness-cleanup.${each}.fixture.ts`,
        );
        const child = Bun.spawn(["bun", "test", ...fixtures], {
            cwd: join(import.meta.dir, ".."),
            env: { ...process.env, HARNESS_PID_FILE: pidFile, HARNESS_ENDING: ending },
            stdout: "ignore",
            stderr: "ignore",
        });
        if (ending === "interrupted") {
            for (let attempt = 0; attempt < 200 && !existsSync(pidFile); attempt++) {
                await Bun.sleep(50);
            }
            child.kill("SIGINT");
        }
        const code = await child.exited;
        const pids = readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
        // A process may take a moment to be reaped once killed.
        for (let attempt = 0; attempt < 40 && pids.some(alive); attempt++) await Bun.sleep(50);
        return { code, started: pids.length, left: pids.filter(alive) };
    } finally {
        rmSync(folder, { recursive: true, force: true });
    }
};

describe("the harness's server", () => {
    test("is stopped when the run passes", async () => {
        const outcome = await runFixture("passed");
        expect(outcome.code).toBe(0);
        expect(outcome.started).toBe(2);
        expect(outcome.left).toEqual([]);
    }, 30_000);

    test("is stopped when the run fails", async () => {
        const outcome = await runFixture("failed");
        expect(outcome.code).not.toBe(0);
        expect(outcome.started).toBe(2);
        expect(outcome.left).toEqual([]);
    }, 30_000);

    test("is stopped when the run is interrupted", async () => {
        const outcome = await runFixture("interrupted");
        expect(outcome.code).not.toBe(0);
        expect(outcome.left).toEqual([]);
    }, 30_000);
});

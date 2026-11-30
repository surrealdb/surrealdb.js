/**
 * A server slow to start does not fail the files that use it: a client file's set-up hook and the
 * harness's both wait for the server as long as the server's own limit, `limits.ts`. Each file
 * runs in a `bun test` of its own, under a `surreal` that answers only twelve seconds after it is
 * started: more than a hook's default five seconds, and less than the server's limit.
 */
import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverStartLimit, startHookLimit } from "./limits.ts";

const delay = 12;

const runSlowly = async (file: string, executable: string) => {
    const child = Bun.spawn(["bun", "test", file], {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, SURREAL_EXECUTABLE_PATH: executable },
        stdout: "pipe",
        stderr: "pipe",
    });
    const [code, output] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    return { code, output };
};

test(
    "a file whose server is slow to start passes, with a client hook and the harness",
    async () => {
        expect(delay * 1000).toBeLessThan(serverStartLimit);
        const folder = mkdtempSync(join(tmpdir(), "slow-start-"));
        try {
            const executable = join(folder, "surreal");
            const real = process.env.SURREAL_EXECUTABLE_PATH ?? "surreal";
            // A `surreal` that starts its server late, and answers `version` at once.
            writeFileSync(
                executable,
                `#!/bin/sh\nif [ "$1" = start ]; then sleep ${delay}; fi\nexec ${JSON.stringify(real)} "$@"\n`,
            );
            chmodSync(executable, 0o755);
            const outcomes = await Promise.all([
                runSlowly("./integration/client/access-auth.test.ts", executable),
                runSlowly("./integration/ported/query/run.test.ts", executable),
            ]);
            for (const outcome of outcomes) {
                expect(outcome.output).toMatch(/ 0 fail/);
                expect(outcome.code).toBe(0);
            }
        } finally {
            rmSync(folder, { recursive: true, force: true });
        }
    },
    startHookLimit * 2,
);

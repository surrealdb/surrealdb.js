/**
 * Decisions 7 and 11: a consumer on TypeScript 5.9, the floor, compiles against the built
 * declarations, the typed statement included, with no content mapper and no TypeScript 7.1.
 *
 * The workspace's own compiler is 7.1, and the TypeScript it locks for the 2.x build tools is 5.8,
 * so this test looks for a 5.9 compiler that is already installed: in the workspace, or in Bun's
 * package cache. It installs nothing. CI's type-check matrix runs the same files under `~5.9.0`
 * whether or not one is found here. Run `bun run build:connection` and `bun run build:sdk` first.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../../../../..");

/** The `tsc` of an installed TypeScript 5.9, newest first, or nothing. */
const findFloorCompiler = (): string | undefined => {
    const inWorkspace = join(root, "node_modules", "typescript");
    const candidates: Array<string> = [];
    if (existsSync(join(inWorkspace, "package.json"))) candidates.push(inWorkspace);
    const cache = process.env.BUN_INSTALL_CACHE_DIR ?? join(homedir(), ".bun", "install", "cache");
    if (existsSync(cache)) {
        for (const entry of readdirSync(cache).sort().reverse()) {
            if (/^typescript@5\.9\.\d+@/.test(entry)) candidates.push(join(cache, entry));
        }
    }
    for (const directory of candidates) {
        const manifest: unknown = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
        const version =
            typeof manifest === "object" && manifest !== null && "version" in manifest
                ? manifest.version
                : undefined;
        if (typeof version === "string" && version.startsWith("5.9.")) {
            return join(directory, "bin", "tsc");
        }
    }
    return undefined;
};

const compiler = findFloorCompiler();
const built = join(root, "packages/sdk/dist/index.d.ts");

describe("decisions 7 and 11: the declarations from the consumer's floor", () => {
    // Skipped only when no TypeScript 5.9 is installed on this machine: CI's matrix runs it.
    test.skipIf(compiler === undefined)(
        "the type tests compile against the built declarations under TypeScript 5.9",
        () => {
            expect(existsSync(built)).toBe(true);
            const run = Bun.spawnSync(
                [
                    process.execPath,
                    compiler ?? "",
                    "--project",
                    "packages/tests/surrealdb/typecheck/tsconfig.built.json",
                ],
                { cwd: root },
            );
            expect(run.stdout.toString() + run.stderr.toString()).toBe("");
            expect(run.exitCode).toBe(0);
        },
        120_000,
    );

    test("CI's type-check matrix includes the floor", () => {
        const workflow = readFileSync(join(root, ".github/workflows/check.yml"), "utf8");
        expect(workflow).toContain('"~5.9.0"');
    });
});

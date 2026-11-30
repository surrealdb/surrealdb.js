/**
 * Tests of `bun run v3:runtime:node:suites` (`v3/GOAL.md`, check 11): the adapters that run the
 * suites under Node give what the suites take from Bun, and every test left to Bun names a test
 * that exists, with its reason.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { countsOf, verdictOf } from "../../../../../scripts/v3-runtime-node-suites.ts";
import * as adapter from "../../runtime/suites/bun.ts";
import { bunOnlyFiles, bunOnlyTargets, bunOnlyTests } from "../../runtime/suites/bun-only.ts";
import * as runner from "../../runtime/suites/bun-test.ts";
import { sets } from "../../runtime/suites/config.ts";

const suites = resolve(import.meta.dir, "../..");

const filesUnder = (folder: string): ReadonlyArray<string> =>
    readdirSync(folder).flatMap((name) => {
        const path = join(folder, name);
        return statSync(path).isDirectory() ? filesUnder(path) : [path];
    });

/** The files of both sets, relative to the suites' folder. */
const files = [
    ...["unit", "fault", "integration"].flatMap((folder) => filesUnder(join(suites, folder))),
]
    .map((path) => relative(suites, path))
    .filter(
        (path) =>
            path.endsWith(".test.ts") ||
            sets.integration.some((each) => each === path) ||
            // The modules the test files import, such as the harness, run under Node too.
            (path.endsWith(".ts") && !path.includes("/browser/")),
    );

describe("the adapters give what the suites take from Bun", () => {
    test("every name a suite reads of the global `Bun` or imports from `bun`", () => {
        const missing = files.flatMap((path) => {
            // This file names `Bun.${name}` in its own checks; it uses nothing of Bun's.
            if (bunOnlyFiles.has(path) || path === "unit/driver/node-suites.test.ts") return [];
            const leftToBun = [...bunOnlyTests]
                .filter(([key]) => key.startsWith(`${path} > `))
                .map(([, reason]) => reason)
                .join(" ");
            const text = readFileSync(join(suites, path), "utf8");
            const read = [...text.matchAll(/\bBun\.([A-Za-z$]+)/g)].map((match) => match[1] ?? "");
            const imported = [...text.matchAll(/import \{([^}]*)\} from "bun"/g)].flatMap((match) =>
                (match[1] ?? "")
                    .split(",")
                    .map((name) => name.trim())
                    .filter((name) => name !== "" && !name.startsWith("type ")),
            );
            return [...read, ...imported]
                .filter((name) => !(name in adapter) && !leftToBun.includes(`Bun.${name}`))
                .map((name) => `${path}: Bun.${name}`);
        });
        expect(missing).toEqual([]);
    });

    test("every name a suite imports from `bun:test`", () => {
        const missing = files.flatMap((path) => {
            const text = readFileSync(join(suites, path), "utf8");
            return [...text.matchAll(/import \{([^}]*)\} from "bun:test"/g)]
                .flatMap((match) => (match[1] ?? "").split(","))
                .map((name) => name.trim().replace(/^type /, ""))
                .filter((name) => name !== "" && !(name in runner))
                .map((name) => `${path}: ${name}`);
        });
        expect(missing).toEqual([]);
    });
});

test("the adapter's `$` runs a command with each value as one word, as Bun's shell does", async () => {
    const folder = join(mkdtempSync(join(tmpdir(), "v3-shell-")), "it's one word; ls");
    mkdirSync(join(folder, "inside"), { recursive: true });
    const ran = await adapter.$`rm -rf ${folder}`.quiet().nothrow();
    expect(ran.exitCode).toBe(0);
    expect(existsSync(folder)).toBe(false);
});

describe("what is left to Bun", () => {
    test("each file left to Bun exists, and gives its reason", () => {
        for (const [path, reason] of bunOnlyFiles) {
            expect(existsSync(join(suites, path))).toBe(true);
            expect(reason.length).toBeGreaterThan(30);
        }
    });

    test("each test left to Bun is a title in its file, and gives its reason", () => {
        for (const [key, reason] of bunOnlyTests) {
            const [path = "", ...titles] = key.split(" > ");
            expect(existsSync(join(suites, path))).toBe(true);
            const text = readFileSync(join(suites, path), "utf8");
            for (const title of titles) expect(text).toContain(JSON.stringify(title));
            expect(reason.length).toBeGreaterThan(30);
        }
    });
});

test("each target left to Bun is one the harness runs, named as the harness names its suites", () => {
    const harness = readFileSync(join(suites, "integration/harness.ts"), "utf8");
    expect(harness).toContain("describe(`${definition.name} over ${target}`");
    for (const [suffix, reason] of bunOnlyTargets) {
        const target = suffix.replace(/^ over /, "");
        expect(harness).toContain(`"${target}"`);
        expect(reason.length).toBeGreaterThan(30);
    }
});

test("the counts are read from vitest's report, todo tests counted as skipped", () => {
    expect(
        countsOf({
            numTotalTests: 10,
            numPassedTests: 7,
            numFailedTests: 1,
            numPendingTests: 1,
            numTodoTests: 1,
        }),
    ).toEqual({ total: 10, passed: 7, failed: 1, skipped: 2 });
});

describe("the verdict of a run", () => {
    const counts = { total: 10, passed: 9, failed: 0, skipped: 1 };

    test("passes when the runner exits 0 and no test failed", () => {
        expect(verdictOf(0, counts)).toEqual({ passed: true });
    });

    test("fails when a test failed, whatever the runner's exit", () => {
        expect(verdictOf(0, { ...counts, failed: 1 }).passed).toBe(false);
        expect(verdictOf(1, { ...counts, failed: 1 }).passed).toBe(false);
    });

    test("fails, and says why, when the runner fails outside any test with no test failed", () => {
        const verdict = verdictOf(1, counts);
        expect(verdict.passed).toBe(false);
        expect(verdict.note).toContain("outside any test");
        expect(verdictOf(null, counts).passed).toBe(false);
    });
});

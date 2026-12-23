/**
 * Tests of `bun run v3:runtime:chromium:suites` (`v3/GOAL.md`, check 11): which test files a page
 * can run, and that each finding recorded for Chromium names a test that exists.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expectedOmissions, omissionChanges } from "../../../../../scripts/v3-browser-scope.ts";
import {
    findingsOf,
    judge,
    needsOf,
    sets,
} from "../../../../../scripts/v3-runtime-chromium-suites.ts";
import { chromiumFindings } from "../../runtime/suites/chromium-findings.ts";

const suites = resolve(import.meta.dir, "../..");

describe("a file a page cannot run", () => {
    test("is one that imports a module of Node, or uses Bun, Node's globals or its process", () => {
        expect(needsOf('import { readFileSync } from "node:fs";')).toBe("imports node:fs");
        expect(needsOf("const run = Bun.spawnSync(['git']);")).toBe("uses the global Bun");
        expect(needsOf("const bytes = Buffer.from('a');")).toBe("uses Node's Buffer");
        expect(needsOf("await new Promise((done) => setImmediate(done));")).toBe(
            "uses Node's setImmediate",
        );
        expect(needsOf("const path = process.env.PATH;")).toBe("uses Node's process");
    });

    test("and not one whose text only says the word global", () => {
        expect(needsOf("global.structuredClone(value);")).toBe("uses Node's global");
        expect(needsOf('test("global headers", () => {});')).toBe(undefined);
        expect(needsOf("// the global `WebSocket`, recorded")).toBe(undefined);
    });

    test("and not one that only names them in a string", () => {
        expect(needsOf('import { expect } from "bun:test";\nconst name = "Buffer";')).toBe(
            undefined,
        );
        expect(needsOf('import * as Effect from "effect/Effect";')).toBe(undefined);
    });
});

test("each finding recorded for Chromium is a title in its file, and says what it found", () => {
    for (const [key, finding] of chromiumFindings) {
        const [path = "", ...titles] = key.split(" > ");
        expect(existsSync(join(suites, path))).toBe(true);
        const text = readFileSync(join(suites, path), "utf8");
        // A suite of the integration harness is described as its name and its target.
        const named = titles.map((title) => title.replace(/ over (ws|http|node|wasm)$/, ""));
        for (const title of named) expect(text).toContain(JSON.stringify(title));
        expect(finding.length).toBeGreaterThan(30);
    }
});

describe("the run against its recorded findings", () => {
    const findings = new Map([["a.test.ts > known", "a finding"]]);

    test("passes when exactly the recorded findings fail", () => {
        const verdict = judge(
            [
                { key: "a.test.ts > known", state: "failed" },
                { key: "a.test.ts > other", state: "passed" },
            ],
            findings,
        );
        expect(verdict).toEqual({ recorded: ["a.test.ts > known"], stale: [], unexpected: [] });
    });

    test("names a recorded finding that passed, or did not run", () => {
        expect(judge([{ key: "a.test.ts > known", state: "passed" }], findings).stale).toEqual([
            "a.test.ts > known",
        ]);
        expect(judge([], findings).stale).toEqual(["a.test.ts > known"]);
    });

    test("names a failure that is not recorded", () => {
        const verdict = judge(
            [
                { key: "a.test.ts > known", state: "failed" },
                { key: "a.test.ts > new", state: "failed" },
            ],
            findings,
        );
        expect(verdict.unexpected).toEqual(["a.test.ts > new"]);
    });
});

test("each set is judged against the findings of its own files, and every finding has a set", () => {
    const findings = new Map([
        ["unit/a.test.ts > known", "a unit finding"],
        ["integration/b.test.ts > known", "an integration finding"],
    ]);
    expect([...findingsOf(sets.unit, findings).keys()]).toEqual(["unit/a.test.ts > known"]);
    expect([...findingsOf(sets.integration, findings).keys()]).toEqual([
        "integration/b.test.ts > known",
    ]);
    const judged = Object.values(sets).reduce(
        (count, folders) => count + findingsOf(folders, chromiumFindings).size,
        0,
    );
    expect(judged).toBe(chromiumFindings.size);
});

test("an unknown omission and an obsolete host-only entry both fail the scope check", () => {
    const expected = new Map([
        ["host", "requires a process"],
        ["now-portable", "former reason"],
    ]);
    expect(omissionChanges(expected, ["host", "new"])).toEqual({
        added: ["new"],
        stale: ["now-portable"],
    });
    expect(omissionChanges(expected, [...expected.keys()])).toEqual({ added: [], stale: [] });
});
test("each excluded file exists and has a reviewed host requirement", () => {
    for (const set of ["unit", "integration"] as const) {
        for (const [file, reason] of expectedOmissions(set)) {
            expect(existsSync(join(suites, file))).toBe(true);
            expect(reason.length).toBeGreaterThan(12);
        }
    }
});

/**
 * Decision 7, as the package says it to a package manager: the TypeScript peer range of
 * `surrealdb` starts at the consumer's floor, 5.9, and admits each compiler CI's type-check matrix
 * runs the type tests under, and no major the matrix does not run. The floor is read from
 * `v3/DECISIONS.md` and the compilers from `.github/workflows/check.yml`, so a range, a decision
 * or a matrix changed alone fails here. `unit/client/floor.test.ts` compiles the type tests under
 * the floor itself.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../../../../..");

/**
 * Whether an npm range admits a version. Only the forms the manifest uses are read, `^x.y.z` and
 * an exact version, joined by `||`; any other form throws, so that the check never passes on
 * syntax it did not read. As npm reads a range, a prerelease is admitted only by its exact form.
 */
const admits = (range: string, version: string): boolean =>
    range.split("||").some((written) => {
        const part = written.trim();
        if (/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(part)) return part === version;
        const caret = /^\^([1-9]\d*)\.(\d+)\.(\d+)$/.exec(part);
        if (caret === null) throw new Error(`a part of the range this test does not read: ${part}`);
        const release = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
        if (release === null) return false;
        const [major, minor, patch] = caret.slice(1).map(Number);
        const [vMajor, vMinor, vPatch] = release.slice(1).map(Number);
        return (
            vMajor === major &&
            (vMinor ?? 0) * 1e6 + (vPatch ?? 0) >= (minor ?? 0) * 1e6 + (patch ?? 0)
        );
    });

const readJson = (path: string): unknown => JSON.parse(readFileSync(join(root, path), "utf8"));

const field = (value: unknown, ...path: ReadonlyArray<string>): unknown =>
    path.reduce<unknown>(
        (at, key) => (typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined),
        value,
    );

describe("decision 7: the TypeScript peer range of surrealdb", () => {
    test("starts at the floor and admits what the type tests run", () => {
        const range = field(
            readJson("packages/sdk/package.json"),
            "peerDependencies",
            "typescript",
        );
        expect(typeof range).toBe("string");
        const peer = typeof range === "string" ? range : "";

        // Decision 7's floor, as it writes it
        const decisions = readFileSync(join(root, "v3/DECISIONS.md"), "utf8");
        const floor = /A consumer needs only what Effect requires: TypeScript (\d+\.\d+) or later/
            .exec(decisions)
            ?.at(1);
        expect(floor).toBe("5.9");

        // The compilers of CI's type-check: each `~x.y.0` leg, and the workspace's own
        const workflow = readFileSync(join(root, ".github/workflows/check.yml"), "utf8");
        const matrix = /\n\s+typescript: \[([^\]]*)\]/.exec(workflow)?.at(1) ?? "";
        const legs = [...matrix.matchAll(/"~(\d+\.\d+)\.0"/g)].map((leg) => `${leg[1]}.0`);
        const own = field(readJson("package.json"), "devDependencies", "typescript-native");
        const preferred = typeof own === "string" ? own.replace(/^npm:typescript@/, "") : "";
        expect(matrix).toContain("preferred");
        expect(legs).toContain(`${floor}.0`);
        for (const version of [...legs, preferred]) {
            expect([version, admits(peer, version)]).toEqual([version, true]);
        }

        // Nothing below the floor, and no major whose compiler the matrix does not run
        expect(admits(peer, "5.8.3")).toBe(false);
        expect(admits(peer, "4.9.5")).toBe(false);
        for (const major of [3, 4, 5, 6, 7, 8, 9, 10]) {
            const admitted = admits(peer, `${major}.999.0`);
            const tested = [...legs, preferred].some((version) => version.startsWith(`${major}.`));
            expect([major, admitted]).toEqual([major, tested]);
        }
    });
});

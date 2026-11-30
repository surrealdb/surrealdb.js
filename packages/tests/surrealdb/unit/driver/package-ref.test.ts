/**
 * Tests of the pure parts of `bun run v3:package-ref` (decision 3): the names a package ref may
 * have, and the check of the manifest it packs. The ref itself is made from a clean clone, which
 * takes an install and a build.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
    isRefName,
    manifestProblems,
    refManifest,
    refNames,
} from "../../../../../scripts/v3-package-ref.ts";

const root = resolve(import.meta.dir, "../../../../..");
const commit = "aadc77d8e5beae0b21f32a82a99cf8ed1aa225d0";

describe("a package ref is named by its version", () => {
    test("a released alpha by its version, a commit not yet released by twelve hex digits too", () => {
        expect(refNames("3.0.0-alpha.2", commit)).toEqual({
            released: "surrealdb-3.0.0-alpha.2",
            unreleased: "surrealdb-3.0.0-alpha.2-aadc77d8e5be",
        });
    });

    test("only those two names are taken", () => {
        expect(isRefName("surrealdb-3.0.0-alpha.2", "3.0.0-alpha.2", commit)).toBe(true);
        expect(isRefName("surrealdb-3.0.0-alpha.2-aadc77d8e5be", "3.0.0-alpha.2", commit)).toBe(
            true,
        );
        expect(isRefName("surrealdb-3.0.0-alpha.1", "3.0.0-alpha.2", commit)).toBe(false);
        expect(isRefName("surrealdb-3.0.0-alpha.2-aadc77d8", "3.0.0-alpha.2", commit)).toBe(false);
        expect(isRefName("v3-effect-complete", "3.0.0-alpha.2", commit)).toBe(false);
        expect(isRefName("surrealdb-3.0.0-alpha.2-aadc77d8e5be", "3.0.0-alpha.2", "HEAD")).toBe(
            false,
        );
    });
});

describe("the manifest of a package ref installs with no build", () => {
    test("an install script is refused, by name", () => {
        expect(manifestProblems({ scripts: { prepare: "bun ../../scripts/prepare.ts" } })).toEqual([
            "scripts.prepare runs on install",
        ]);
        expect(manifestProblems({ scripts: { postinstall: "node x.js" } })).toEqual([
            "scripts.postinstall runs on install",
        ]);
    });

    test("a dependency that does not resolve from npm is refused", () => {
        expect(
            manifestProblems({
                dependencies: { "@surrealdb/sqon": "workspace:^", uuidv7: "^1.0.1" },
                devDependencies: { local: "file:../connection" },
                optionalDependencies: { here: "../there" },
            }),
        ).toEqual([
            "dependencies.@surrealdb/sqon is workspace:^, not from npm",
            "devDependencies.local is file:../connection, not from npm",
            "optionalDependencies.here is ../there, not from npm",
        ]);
    });

    test("the SDK's own manifest is refused as it is, and taken once its scripts and development dependencies are gone", () => {
        const manifest = JSON.parse(
            readFileSync(resolve(root, "packages/sdk/package.json"), "utf8"),
        );
        expect(manifestProblems(manifest).length).toBeGreaterThan(0);
        const packed = refManifest(manifest);
        expect(manifestProblems(packed)).toEqual([]);
        expect(packed).not.toHaveProperty("scripts");
        expect(packed).not.toHaveProperty("devDependencies");
        expect(packed).toHaveProperty("dependencies", manifest.dependencies);
        expect(packed).toHaveProperty("exports", manifest.exports);
    });
});

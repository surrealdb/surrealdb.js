/**
 * Tests of the pure parts of `bun run v3:package-ref` (decision 3): its command line, the names a
 * ref of the SDK or of the Node engine may have, and the check of the manifest it packs. The ref itself is made from a clean clone, which
 * takes an install and a build.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
    isRefName,
    manifestProblems,
    packages,
    parseArgs,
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

describe("a ref of the Node engine is named apart from the SDK's", () => {
    test("surrealdb-node, by its version, and twelve hex digits for a commit not yet released", () => {
        expect(refNames("4.0.0", commit, "node")).toEqual({
            released: "surrealdb-node-4.0.0",
            unreleased: "surrealdb-node-4.0.0-aadc77d8e5be",
        });
    });

    test("a name of one package is refused for the other", () => {
        expect(isRefName("surrealdb-node-4.0.0", "4.0.0", commit, "node")).toBe(true);
        expect(isRefName("surrealdb-node-4.0.0-aadc77d8e5be", "4.0.0", commit, "node")).toBe(true);
        expect(isRefName("surrealdb-4.0.0", "4.0.0", commit, "node")).toBe(false);
        expect(isRefName("surrealdb-node-4.0.0", "4.0.0", commit, "sdk")).toBe(false);
        expect(isRefName("surrealdb-node-4.0.0", "4.0.0", commit)).toBe(false);
        expect(isRefName("surrealdb-node-4.0.0-aadc77d8", "4.0.0", commit, "node")).toBe(false);
    });

    test("the engine is built after what it imports, and packed from its own directory", () => {
        expect(packages.node).toEqual({
            name: "@surrealdb/node",
            directory: "packages/node",
            builds: ["build:sqon", "build:connection", "build:sdk", "build:node"],
            prefix: "surrealdb-node",
        });
        const manifest = JSON.parse(
            readFileSync(resolve(root, packages.node.directory, "package.json"), "utf8"),
        );
        expect(manifest.name).toBe(packages.node.name);
        expect(manifestProblems(manifest)).toContain("scripts.prepare runs on install");
        const packed = refManifest(manifest);
        expect(manifestProblems(packed)).toEqual([]);
        expect(packed).toHaveProperty("peerDependencies", manifest.peerDependencies);
        expect(packed).toHaveProperty("exports", manifest.exports);
    });
});

test("the WASM package keeps its worker and requires its own tag", () => {
    const tag = "surrealdb-wasm-4.0.0";
    expect(parseArgs(["HEAD", "--package", "wasm", "--tag", tag])).toEqual({
        ok: true,
        pkg: "wasm",
        tag,
        ref: "HEAD",
    });
    expect(isRefName(tag, "4.0.0", commit, "wasm")).toBe(true);
    expect(isRefName(tag, "4.0.0", commit, "node")).toBe(false);
    expect(isRefName(tag, "4.0.0", commit, "sdk")).toBe(false);
    expect(isRefName("surrealdb-node-4.0.0", "4.0.0", commit, "wasm")).toBe(false);
    expect(packages.wasm.builds).toEqual([
        "build:sqon",
        "build:connection",
        "build:sdk",
        "build:wasm",
    ]);
    const manifest = JSON.parse(
        readFileSync(resolve(root, packages.wasm.directory, "package.json"), "utf8"),
    );
    expect(manifest.name).toBe("@surrealdb/wasm");
    const packed = refManifest(manifest);
    expect(manifestProblems(packed)).toEqual([]);
    expect(packed).toHaveProperty("peerDependencies", manifest.peerDependencies);
    expect(packed).toHaveProperty("exports", manifest.exports);
    expect(manifest.exports["./worker"].default).toBe("./dist/worker-agent.mjs");
});

describe("the command line", () => {
    test("the SDK is the default, and --package node asks for the engine", () => {
        expect(parseArgs(["HEAD"])).toEqual({ ok: true, ref: "HEAD", pkg: "sdk", tag: undefined });
        expect(parseArgs(["HEAD", "--package", "node", "--tag", "surrealdb-node-4.0.0"])).toEqual({
            ok: true,
            ref: "HEAD",
            pkg: "node",
            tag: "surrealdb-node-4.0.0",
        });
        expect(parseArgs(["--package", "sdk", "HEAD"])).toEqual({
            ok: true,
            ref: "HEAD",
            pkg: "sdk",
            tag: undefined,
        });
    });

    test("an unknown package, an option with no value, a second commit and no commit are refused", () => {
        expect(parseArgs(["HEAD", "--package", "browser"])).toEqual({
            ok: false,
            problem: "unknown package: browser (expected sdk, node or wasm)",
        });
        expect(parseArgs(["HEAD", "--package"])).toEqual({
            ok: false,
            problem: "--package takes a value",
        });
        expect(parseArgs(["HEAD", "--tag", "--package", "node"])).toEqual({
            ok: false,
            problem: "--tag takes a value",
        });
        expect(parseArgs(["HEAD", "main"])).toEqual({
            ok: false,
            problem: "one commit, not HEAD and main",
        });
        expect(parseArgs(["--package", "node"])).toEqual({
            ok: false,
            problem: "a commit is needed",
        });
        expect(parseArgs(["HEAD", "--pakage", "node"])).toEqual({
            ok: false,
            problem: "--pakage is not an option",
        });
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

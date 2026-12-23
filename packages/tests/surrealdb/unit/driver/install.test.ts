/**
 * Tests of installing from git (decision 3): the `prepare` script every published package runs,
 * and the pure parts of `bun run v3:link`. The install itself is `bun run v3:link`, which needs
 * pnpm and the network.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
    decide,
    distPresent,
    entryFiles,
    publishedPackages,
} from "../../../../../scripts/prepare.ts";
import {
    addressOf,
    consumerManifest,
    consumerWorkspace,
    githubSource,
    judge,
    nodeCommand,
    pnpmCommand,
} from "../../../../../scripts/v3-link.ts";

const root = resolve(import.meta.dir, "../../../../..");

describe("the prepare script decides", () => {
    test("a package whose dist is present is left alone, whoever installs it", () => {
        expect(decide({ npm_config_user_agent: "pnpm/12.23.0" }, true)).toBe("built");
        expect(decide({ npm_config_user_agent: "bun/1.4.5" }, true)).toBe("built");
    });

    test("Bun's own install of the workspace does not build: that is `bun run build`", () => {
        expect(decide({ npm_config_user_agent: "bun/1.4.5 npm/? node/v26" }, false)).toBe(
            "workspace",
        );
        expect(decide({ npm_config_user_agent: "bun/1.4.5", SURREALDB_PREPARE: "1" }, false)).toBe(
            "build",
        );
    });

    test("another package manager preparing a git dependency builds", () => {
        for (const agent of [
            "pnpm/12.23.0 npm/? node/? darwin arm64",
            "npm/11.0.0",
            "yarn/4.0.0",
        ]) {
            expect(decide({ npm_config_user_agent: agent }, false)).toBe("build");
        }
        expect(decide({}, false)).toBe("build");
    });

    test("a build is present when every JavaScript file the manifest names exists", () => {
        const directory = mkdtempSync(join(tmpdir(), "prepare-"));
        try {
            writeFileSync(
                join(directory, "package.json"),
                JSON.stringify({
                    exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.mjs" } },
                }),
            );
            expect(distPresent(directory)).toBe(false);
            mkdirSync(join(directory, "dist"));
            expect(distPresent(directory)).toBe(false);
            // What an interrupted build leaves behind is not a build.
            writeFileSync(join(directory, "dist", "interrupted.chunk"), "");
            expect(distPresent(directory)).toBe(false);
            writeFileSync(join(directory, "dist", "index.mjs"), "");
            expect(distPresent(directory)).toBe(false);
            writeFileSync(join(directory, "dist", "index.d.ts"), "");
            expect(distPresent(directory)).toBe(true);
            // A build that has not written its declarations yet is not a build either.
            expect(entryFiles({ main: "./dist/a.mjs", exports: { x: "./dist/b.d.ts" } })).toEqual([
                "dist/a.mjs",
                "dist/b.d.ts",
            ]);
            expect(
                entryFiles({ exports: { worker: { types: "./dist/worker-agent.d.ts" } } }),
            ).toEqual([]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    test("it knows every published package by its directory and name", async () => {
        for (const [directory, name] of Object.entries(publishedPackages)) {
            const manifest = await Bun.file(
                join(root, "packages", directory, "package.json"),
            ).json();
            expect(manifest.name).toBe(name);
        }
    });
});

describe("v3:link", () => {
    const address = addressOf("git+file:///repo", "abc123");

    test("installs the SDK's directory of one commit", () => {
        expect(address).toBe("git+file:///repo#abc123&path:/packages/sdk");
        expect(consumerManifest(address, "4.1.7").devDependencies).toEqual({
            typescript: "~5.9.0",
        });
        expect(consumerManifest(address, "4.1.7").dependencies).toEqual({
            effect: "4.1.7",
            "@surrealdb/effect": address,
        });
    });

    test("allows a GitHub install under the key pnpm gives its codeload tarball", () => {
        expect(consumerWorkspace(addressOf("github:owner/repo", "abc123"))).toBe(
            "allowBuilds:\n  '@surrealdb/effect@https://codeload.github.com/owner/repo/tar.gz/abc123#path:/packages/sdk': true\n",
        );
    });

    test("allows that package's build and changes no other setting", () => {
        expect(consumerWorkspace(address)).toBe(
            "allowBuilds:\n  '@surrealdb/effect@git+file:///repo#abc123&path:/packages/sdk': true\n",
        );
        expect(consumerWorkspace("it's")).toContain("'@surrealdb/effect@it''s'");
    });

    test("passes a check only when the probe printed it true", () => {
        const checks = ["client", "oneEffect"];
        expect(judge('noise\n{"client":true,"oneEffect":true}\n', checks)).toEqual([
            { check: "client", passed: true },
            { check: "oneEffect", passed: true },
        ]);
        expect(judge('{"client":true,"oneEffect":false}', checks)[1]?.passed).toBe(false);
        expect(judge('{"client":"true"}', checks)[0]?.passed).toBe(false);
        expect(judge("not json", checks).every(({ passed }) => !passed)).toBe(true);
    });
});

describe("v3:link runs under the Node version it is given", () => {
    test("with --node, Node and pnpm both run under that version through fnm", () => {
        expect(nodeCommand("22.19.0")).toEqual(["fnm", "exec", "--using=22.19.0", "--", "node"]);
        expect(pnpmCommand("22.19.0")).toEqual(["fnm", "exec", "--using=22.19.0", "--", "pnpm"]);
    });

    test("without it, the node and pnpm on the path", () => {
        expect(nodeCommand(undefined)).toEqual(["node"]);
        expect(pnpmCommand(undefined)).toEqual(["pnpm"]);
    });
});

test("--repo names the repository a remote install fetches from", () => {
    expect(addressOf(githubSource("owner/fork"), "abc")).toBe(
        "github:owner/fork#abc&path:/packages/sdk",
    );
});

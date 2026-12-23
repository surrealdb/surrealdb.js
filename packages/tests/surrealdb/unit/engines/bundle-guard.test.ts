/**
 * Tests of the engines' build guard (decision 4), in `packages/node/bundle-guard.ts`: an engine's
 * bundle holds no module of `@surrealdb/sqon`, so the value classes and the codec exist once at
 * run time, in `surrealdb`. Each engine entry is bundled as its `build.ts` bundles it; each
 * fixture is an entry written to a directory of its own.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { engineBundle, isSqonModule } from "../../../../node/bundle-guard.ts";

const root = resolve(import.meta.dir, "../../../../..");
// Under the workspace's node_modules, so that the packages of the workspace resolve as they do
// for an engine, and git and the checks ignore it.
const fixtures = join(root, "node_modules", ".v3-engine-bundle-fixtures");

const entry = (name: string, source: string): string => {
    mkdirSync(join(fixtures, name), { recursive: true });
    const input = join(fixtures, name, "index.ts");
    writeFileSync(input, source);
    return input;
};

afterAll(() => rmSync(fixtures, { recursive: true, force: true }));

const effect = /^effect(\/|$)/;
const output = { format: "esm" } as const;

/** Each engine entry, with what its `build.ts` keeps external. */
const engines = [
    ["packages/node/src-ts/index.ts", ["@surrealdb/effect", "@surrealdb/node-native", effect]],
    ["packages/wasm/src-ts/index.ts", ["@surrealdb/effect", "@surrealdb/wasm-native", effect]],
    ["packages/wasm/src-ts/worker/worker-agent.ts", ["@surrealdb/wasm-native"]],
] as const;

describe("decision 4: an engine's bundle holds no copy of the value classes or the codec", () => {
    for (const [input, external] of engines) {
        test(`${input} holds no module of @surrealdb/sqon`, async () => {
            const { copied } = await engineBundle(join(root, input), [...external], output);
            expect(copied).toEqual([]);
        });
    }

    test("an entry that imports @surrealdb/sqon is refused", async () => {
        const input = entry("copies", 'export { CborCodec } from "@surrealdb/sqon";\n');
        const { copied } = await engineBundle(input, ["@surrealdb/effect", effect], output);
        expect(copied.length).toBeGreaterThan(0);
        expect(copied.every(isSqonModule)).toBe(true);
    });

    test("an entry that takes the codec from surrealdb keeps it as an import", async () => {
        const input = entry("takes", 'export { CborCodec } from "@surrealdb/effect";\n');
        const { copied } = await engineBundle(input, ["@surrealdb/effect", effect], output);
        expect(copied).toEqual([]);
    });

    test("a module is sqon's by its package, from source, a build or an installed copy", () => {
        expect(isSqonModule("/repo/packages/sqon/src/value/record-id.ts")).toBe(true);
        expect(isSqonModule("/repo/packages/sqon/dist/sqon.mjs")).toBe(true);
        expect(isSqonModule("C:\\repo\\node_modules\\@surrealdb\\sqon\\dist\\sqon.mjs")).toBe(true);
        expect(isSqonModule("/repo/packages/sdk/dist/index.mjs")).toBe(false);
        expect(isSqonModule("/repo/packages/node/src-ts/embedded/engine.ts")).toBe(false);
    });
});

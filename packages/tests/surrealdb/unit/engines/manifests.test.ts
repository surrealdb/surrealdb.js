/**
 * Decision 5 for the engine packages: `effect` is a peer of `@surrealdb/node` and
 * `@surrealdb/wasm`, never a dependency, at the range the core asks for, so an application has one
 * copy of Effect (F43). Facts of manifests, so the proof is a test that reads them. That each
 * build keeps `effect` external is in its `build.ts`; `v3:imports` reads what the entries import.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../../../../..");
const text = (path: string): string => readFileSync(resolve(root, path), "utf8");

interface Manifest {
    readonly dependencies?: Readonly<Record<string, string>>;
    readonly peerDependencies?: Readonly<Record<string, string>>;
}
// A manifest is JSON that this repository wrote. Its fields are read as optional, so the type
// assertion only names what the test reads.
const manifest = (path: string): Manifest => JSON.parse(text(path)) as Manifest;

describe("decision 5: effect is a peer of the engine packages", () => {
    test.each(["node", "wasm"])("@surrealdb/%s asks for effect as a peer", (name) => {
        const { dependencies = {}, peerDependencies = {} } = manifest(
            `packages/${name}/package.json`,
        );
        const core = manifest("packages/sdk/package.json").peerDependencies?.effect;
        expect(peerDependencies.effect).toBe(core ?? "the core's range");
        expect(peerDependencies.effect).toBe("^4.1.7");
        expect(dependencies.effect).toBeUndefined();
    });
});

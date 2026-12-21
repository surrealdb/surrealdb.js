/**
 * The `surrealdb` package is the Promise entry of `@surrealdb/effect` under another name. It holds
 * no code of its own, so the classes, service keys and error classes exist once. A Promise user
 * installs `effect` through it, and never imports it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../../../../..");
const text = (path: string): string => readFileSync(resolve(root, path), "utf8");

interface Manifest {
    readonly name?: string;
    readonly dependencies?: Readonly<Record<string, string>>;
    readonly peerDependencies?: Readonly<Record<string, string>>;
}
// type assertion: a manifest is JSON the repository holds, and each test reads only the fields it names
const manifest = (path: string): Manifest => JSON.parse(text(path)) as Manifest;

describe("the surrealdb package", () => {
    const surrealdb = manifest("packages/surrealdb/package.json");
    const client = manifest("packages/sdk/package.json");

    test("is named surrealdb and the client is named @surrealdb/effect", () => {
        expect(surrealdb.name).toBe("surrealdb");
        expect(client.name).toBe("@surrealdb/effect");
    });

    test("depends on the client and on effect, and asks for no peer but TypeScript", () => {
        expect(surrealdb.dependencies?.["@surrealdb/effect"]).toBeDefined();
        expect(surrealdb.dependencies?.effect).toBe(client.peerDependencies?.effect);
        expect(Object.keys(surrealdb.peerDependencies ?? {})).toEqual(["typescript"]);
    });

    test("re-exports the Promise entry and holds no code of its own", () => {
        const entry = `export * from "@surrealdb/effect/promise";\n`;
        expect(text("packages/surrealdb/src/index.ts")).toBe(entry);
        expect(text("packages/surrealdb/build.ts")).toContain(entry.trimEnd());
    });
});

/**
 * The engines read a server's error and gate a feature by version with the core's own
 * `readServerError` and `versionSupports`, which `surrealdb` exports for a transport built
 * outside the core. They carried copies of both until it did; the copies are gone, so nothing can
 * drift from the core.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../../../../..");
const embedded = join(root, "packages/node/src-ts/embedded");

describe("the engines hold no copy of the core", () => {
    test("the copied modules are gone", () => {
        expect(existsSync(join(embedded, "server-error.ts"))).toBe(false);
        expect(existsSync(join(embedded, "version.ts"))).toBe(false);
        expect(readdirSync(embedded)).toEqual(["engine.ts"]);
    });

    test("the engine takes both from the core's entry", () => {
        const engine = readFileSync(join(embedded, "engine.ts"), "utf8");
        const fromCore = engine.slice(engine.indexOf("import {\n    Capability"));
        const imported = fromCore.slice(0, fromCore.indexOf('} from "@surrealdb/effect";'));
        expect(imported).toContain("readServerError,");
        expect(imported).toContain("versionSupports,");
    });
});

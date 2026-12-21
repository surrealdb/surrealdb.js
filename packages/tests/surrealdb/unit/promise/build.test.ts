/**
 * Decision 14 through the build: `surrealdb/promise` resolves to the built entry, which
 * imports the built core, so an error a Promise rejects with is an instance of the class the
 * entry exports, and the entry declares no error class of its own. Run `bun run build:sdk` first.
 */
import { describe, expect, test } from "bun:test";
import { Table } from "@surrealdb/effect";
import * as Built from "@surrealdb/effect/promise";
import { fakeLayer } from "./fake.ts";

const bundle = (file: string): Promise<string> =>
    Bun.file(new URL(`../../../../sdk/dist/${file}`, import.meta.url)).text();

describe("decision 14: the built facade holds no copy of the core", () => {
    test("the bundle imports the core and declares no class of it", async () => {
        const text = await bundle("promise.mjs");
        expect(text).toContain('from "./index.mjs"');
        expect(text).not.toContain("TaggedError(");
        expect(text).not.toMatch(/class Surreal\w*Error/);
    });

    test("a rejection of the built facade is an instance of the class it exports", async () => {
        // A service is found by its string key, so the built runtime finds the scripted one.
        const db = await Built.SurrealClient.connect(fakeLayer([]));
        await db.close();
        const rejected = await db.select(new Table("person")).then(
            () => "resolved",
            (reason: unknown) => reason,
        );
        expect(rejected).toBeInstanceOf(Built.SurrealConnectionUnavailableError);
        expect(Built.isSurrealError(rejected)).toBe(true);
        if (Built.isSurrealError(rejected)) expect(Built.deliveryOf(rejected)).toBe("never-sent");
    });
});

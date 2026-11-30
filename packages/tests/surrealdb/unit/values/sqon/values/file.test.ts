/**
 * Ported from 2.x `packages/tests/surrealdb/unit/sqon/values/file.test.ts`, against
 * `@surrealdb/sqon`.
 */
import { describe, expect, test } from "bun:test";
import { FileRef } from "@surrealdb/sqon";

describe("File", () => {
    test("formatting", () => {
        const file = new FileRef("hello world", "/foo bar/test.json");

        expect(file.toString()).toBe("hello\\ world:/foo\\ bar/test.json");
    });
});

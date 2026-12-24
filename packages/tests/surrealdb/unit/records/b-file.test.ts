/**
 * What every test left unasserted: two file references with the same key in different buckets
 * are not equal.
 */
import { describe, expect, test } from "bun:test";
import { FileRef } from "@surrealdb/sqon";

describe("FileRef#equals", () => {
    test("the same key in another bucket is another file", () => {
        expect(new FileRef("one", "/a.txt").equals(new FileRef("two", "/a.txt"))).toBe(false);
        expect(new FileRef("one", "/a.txt").equals(new FileRef("one", "/a.txt"))).toBe(true);
    });
});

/**
 * `equals`, re-exported from `@surrealdb/sqon` as 2.2.2 has it. The ported tests check only
 * values that are equal; these are values that are not, each told apart by the rule for its kind.
 */
import { describe, expect, test } from "bun:test";
import { equals, RecordId } from "@surrealdb/sqon";

describe("equals tells apart", () => {
    test("dates, regexes, value classes and objects that differ", () => {
        expect(equals(new Date(1), new Date(1))).toBe(true);
        expect(equals(new Date(1), new Date(2))).toBe(false);
        expect(equals(/a/g, /a/g)).toBe(true);
        expect(equals(/a/g, /a/i)).toBe(false);
        expect(equals(new RecordId("person", 1), new RecordId("person", 2))).toBe(false);
        expect(equals({ a: 1 }, { a: 1, b: 2 })).toBe(false);
        expect(equals({ a: 1, b: 2 }, { a: 1 })).toBe(false);
        expect(equals({ a: { b: 1 } }, { a: { b: 2 } })).toBe(false);
        expect(equals([1, 2], [1, 2])).toBe(true);
        expect(equals([1, 2], [2, 1])).toBe(false);
    });
});

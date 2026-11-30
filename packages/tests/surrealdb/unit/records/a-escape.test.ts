/**
 * `escapeRangeBound` of 2.2.2, changed: a bound that is a number no record id key can be is
 * written as a value, not as a key, so it is not refused as `escapeNumber` refuses it.
 */
import { describe, expect, test } from "bun:test";
import { BoundExcluded, BoundIncluded, escapeRangeBound } from "@surrealdb/sqon";

describe("escapeRangeBound", () => {
    test("a number no key can be is written as a value, and a key number as its digits", () => {
        expect(escapeRangeBound(new BoundIncluded(1.5))).toBe("1.5");
        expect(escapeRangeBound(new BoundExcluded(Number.NaN))).toBe("NaN");
        expect(escapeRangeBound(new BoundIncluded(2 ** 64))).toBe("18446744073709552000");
        expect(escapeRangeBound(new BoundIncluded(5))).toBe("5");
        expect(escapeRangeBound(undefined)).toBe("");
    });
});

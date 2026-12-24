/**
 * What every test left unasserted: two ranges over the same values whose end is included in one
 * and excluded in the other are not equal.
 */
import { describe, expect, test } from "bun:test";
import { BoundExcluded, BoundIncluded, Range } from "@surrealdb/sqon";

describe("Range#equals", () => {
    test("an included end and an excluded end of the same value are different ranges", () => {
        const included = new Range(new BoundIncluded(1), new BoundIncluded(5));
        const excluded = new Range(new BoundIncluded(1), new BoundExcluded(5));
        expect(included.equals(excluded)).toBe(false);
        expect(included.equals(new Range(new BoundIncluded(1), new BoundIncluded(5)))).toBe(true);
    });
});

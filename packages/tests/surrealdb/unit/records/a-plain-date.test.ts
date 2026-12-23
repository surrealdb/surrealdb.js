/**
 * `PlainDate`, re-exported from `@surrealdb/sqon`: a count of days from 1970-01-01 is a date from
 * `-infinity` to `infinity`, and one past either end is refused.
 */
import { describe, expect, test } from "bun:test";
import { InvalidDateError, PlainDate } from "@surrealdb/sqon";

describe("PlainDate made from days", () => {
    test("holds every day from -infinity to infinity, and refuses one past either", () => {
        const max = new PlainDate("infinity").days;
        const min = new PlainDate("-infinity").days;
        expect(new PlainDate(max).days).toBe(max);
        expect(new PlainDate(min).days).toBe(min);
        expect(() => new PlainDate(max + 1)).toThrow(InvalidDateError);
        expect(() => new PlainDate(min - 1)).toThrow(InvalidDateError);
    });
});

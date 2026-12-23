/**
 * `PlainTime`, re-exported from `@surrealdb/sqon`: a count of nanoseconds past midnight is a time
 * from 00:00:00 to 24:00:00, and one past 24:00:00 is refused, as text past it is.
 */
import { describe, expect, test } from "bun:test";
import { InvalidDateError, PlainTime } from "@surrealdb/sqon";

const day = 86_400 * 1_000_000_000;

describe("PlainTime made from nanoseconds", () => {
    test("holds 0 to 24:00:00, and refuses a nanosecond past it", () => {
        expect(new PlainTime(0).nanos).toBe(0);
        expect(new PlainTime(day).nanos).toBe(day);
        expect(() => new PlainTime(day + 1)).toThrow(InvalidDateError);
        expect(() => new PlainTime(-1)).toThrow(InvalidDateError);
    });
});

/**
 * `Timestamp`, re-exported from `@surrealdb/sqon`: a moment from `-infinity` to `infinity`, the
 * range its text names, and nothing past either end.
 */
import { describe, expect, test } from "bun:test";
import { InvalidDateError, Timestamp } from "@surrealdb/sqon";

describe("Timestamp", () => {
    test("holds every second from -infinity to infinity, and refuses one past either", () => {
        const max = new Timestamp("infinity").seconds;
        const min = new Timestamp("-infinity").seconds;
        expect(new Timestamp([max, 0]).seconds).toBe(max);
        expect(new Timestamp([min, 0]).seconds).toBe(min);
        expect(() => new Timestamp([max + 1, 0])).toThrow(InvalidDateError);
        expect(() => new Timestamp([min - 1, 0])).toThrow(InvalidDateError);
    });
});

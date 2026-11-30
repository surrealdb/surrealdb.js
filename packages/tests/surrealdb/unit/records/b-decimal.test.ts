/**
 * What the ported decimal tests left unasserted: a remainder by zero is the SDK's own
 * `InvalidDecimalError`, not the `RangeError` a `bigint` division by zero throws; and a remainder
 * has the sign of the dividend, as 2.2.2's has it.
 */
import { describe, expect, test } from "bun:test";
import { Decimal, InvalidDecimalError } from "@surrealdb/sqon";

describe("a decimal by zero", () => {
    test("mod by zero is an InvalidDecimalError", () => {
        expect(() => new Decimal("1.5").mod(new Decimal("0"))).toThrow(InvalidDecimalError);
    });
});

describe("a remainder", () => {
    test("has the sign of the dividend, not of the divisor", () => {
        expect(new Decimal("-7.5").mod(new Decimal("2")).toString()).toBe("-1.5");
        expect(new Decimal("7.5").mod(new Decimal("-2")).toString()).toBe("1.5");
        expect(new Decimal("-7").mod(new Decimal("2.5")).toString()).toBe("-2");
    });
});

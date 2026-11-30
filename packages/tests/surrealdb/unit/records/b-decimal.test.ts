/**
 * What the ported decimal tests left unasserted: a remainder by zero is the SDK's own
 * `InvalidDecimalError`, not the `RangeError` a `bigint` division by zero throws.
 */
import { describe, expect, test } from "bun:test";
import { Decimal, InvalidDecimalError } from "@surrealdb/sqon";

describe("a decimal by zero", () => {
    test("mod by zero is an InvalidDecimalError", () => {
        expect(() => new Decimal("1.5").mod(new Decimal("0"))).toThrow(InvalidDecimalError);
    });
});

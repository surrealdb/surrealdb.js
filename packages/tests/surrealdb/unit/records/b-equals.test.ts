/**
 * `equals` of `@surrealdb/sqon`, kept as 2.2.2 has it (`sqon/src/utils/equals.ts`): a bigint and a
 * number are equal when they hold the same integer, either way round and past the largest safe
 * number, as the server sends an integer as either. The ported 2.x test has no such case.
 */
import { describe, expect, test } from "bun:test";
import { equals } from "@surrealdb/sqon";

describe("equals of a bigint and a number", () => {
    test("is true for the same integer, either way round, and false for another", () => {
        expect(equals(1n, 1)).toBe(true);
        expect(equals(1, 1n)).toBe(true);
        expect(equals(2n, 1)).toBe(false);
        expect(equals(1, 2n)).toBe(false);
        expect(equals({ n: [5n] }, { n: [5] })).toBe(true);
    });

    test("past the largest safe number, compares as bigints", () => {
        const big = 2 ** 60;
        expect(equals(BigInt(big), big)).toBe(true);
        expect(equals(big, BigInt(big))).toBe(true);
        expect(equals(BigInt(big) + 1n, big)).toBe(false);
        expect(equals(big, BigInt(big) + 1n)).toBe(false);
    });
});

/**
 * Ported from 2.x `packages/tests/surrealdb/unit/utilities/equals.test.ts`, against
 * `@surrealdb/sqon`.
 */
import { describe, expect, test } from "bun:test";
import { BoundExcluded, BoundIncluded, equals, RecordId, RecordIdRange } from "@surrealdb/sqon";
import { mockValue } from "./mock-value.ts";

describe("equals()", () => {
    test("mixed numeric record keys compare exactly in either order", () => {
        const edge = 2n ** 53n;
        const left = new RecordId("item", [-edge - 1n]);
        const right = new RecordId("item", [-(2 ** 53)]);
        expect(left.equals(right)).toBeFalse();
        expect(right.equals(left)).toBeFalse();
        expect(right.equals(new RecordId("item", [-edge]))).toBeTrue();
        for (const n of [NaN, Infinity, -Infinity, 1.5]) {
            expect(equals(n, edge + 1n)).toBeFalse();
            expect(equals(edge + 1n, n)).toBeFalse();
        }
    });

    test("record ids", () => {
        const first = new RecordId("hello", "world");
        const second = new RecordId("hello", "world");

        expect(equals(first, second)).toBeTrue();
    });

    test("record id ranges", () => {
        const first = new RecordIdRange("alphabet", new BoundIncluded("a"), new BoundExcluded("z"));
        const second = new RecordIdRange(
            "alphabet",
            new BoundIncluded("a"),
            new BoundExcluded("z"),
        );

        expect(equals(first, second)).toBeTrue();
    });

    test("deep equality", () => {
        const first = mockValue();
        const second = mockValue();

        expect(equals(first, second)).toBeTrue();
    });
});

/**
 * 2.2.2's `packages/tests/surrealdb/unit/utilities/string-prefixes.test.ts`, ported: the tags `s`,
 * `d`, `r` and `u` (ruling 8 of the second review), each with the case of D36. 2.2.2's `d`, `r`
 * and `u` handed `s` their values as one array, so a value after the first was written into the
 * first slot; each case below with more than one value fails on that code.
 */
import { describe, expect, test } from "bun:test";
import { DateTime, d, r, StringRecordId, s, Uuid, u } from "../../../../sdk/src/index.ts";

describe("string prefixes", () => {
    test("s", () => {
        expect(s`Hello World!`).toBe("Hello World!");
        expect(s`Hello ${"World"}!`).toBe("Hello World!");
        expect(s`Hello ${"World"}! ${123}`).toBe("Hello World! 123");
        // A falsy value is written, as a template literal writes it.
        expect(s`${0}${false}${""}${0n}`).toBe("0false0");
    });

    test("d", () => {
        expect(d`2024-09-18T13:27:42.050Z`).toEqual(new DateTime("2024-09-18T13:27:42.050Z"));
    });

    test("d writes each value in its own slot (D36)", () => {
        const [year, month, day] = [2024, "09", 18];
        expect(d`${year}-${month}-${day}T13:27:42.050Z`).toEqual(
            new DateTime("2024-09-18T13:27:42.050Z"),
        );
    });

    test("r", () => {
        expect(r`person:123`).toMatchObject(new StringRecordId("person:123"));
    });

    test("r writes each value in its own slot (D36)", () => {
        const [table, id] = ["person", 123];
        expect(r`${table}:${id}`).toEqual(new StringRecordId("person:123"));
    });

    test("u", () => {
        expect(u`3c467084-4ac4-4938-b26a-13cadf3ab7e9`).toMatchObject(
            new Uuid("3c467084-4ac4-4938-b26a-13cadf3ab7e9"),
        );
    });

    test("u writes each value in its own slot (D36)", () => {
        const [head, tail] = ["3c467084", "13cadf3ab7e9"];
        expect(u`${head}-4ac4-4938-b26a-${tail}`).toEqual(
            new Uuid("3c467084-4ac4-4938-b26a-13cadf3ab7e9"),
        );
    });
});

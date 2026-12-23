/**
 * `InvalidTableError`, re-exported from `@surrealdb/sqon`: what a `Table` throws when it is made
 * from a name that is not text, as a caller without types may make it.
 */
import { describe, expect, test } from "bun:test";
import { InvalidTableError, SqonError, Table } from "@surrealdb/sqon";

describe("InvalidTableError", () => {
    test("is thrown by a table made from a name that is not text, and is a SqonError", () => {
        expect(new Table("person").name).toBe("person");
        // `Reflect.construct` passes what the constructor's type refuses, as untyped code would
        const made = () => Reflect.construct(Table, [1]);
        expect(made).toThrow(InvalidTableError);
        expect(made).toThrow(SqonError);
    });
});

/**
 * What every test left unasserted: two record ids with the same id in different tables are not
 * equal, and the same table and id are.
 */
import { describe, expect, test } from "bun:test";
import { RecordId } from "@surrealdb/sqon";

describe("RecordId#equals", () => {
    test("the same id in another table is another record", () => {
        expect(new RecordId("person", 1).equals(new RecordId("user", 1))).toBe(false);
        expect(new RecordId("person", 1).equals(new RecordId("person", 1))).toBe(true);
    });
});

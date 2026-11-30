/**
 * Ported from 2.x `packages/tests/surrealdb/unit/sqon/values/table.test.ts`, against
 * `@surrealdb/sqon`.
 */
import { describe, expect, test } from "bun:test";
import { Table } from "@surrealdb/sqon";

describe("Table", () => {
    test("construct from string", () => {
        const table = new Table("users");
        expect(table.name).toBe("users");
    });

    test("rejects non-string", () => {
        // @ts-expect-error a table name is text; the guard below is for a caller with no types
        expect(() => new Table(123)).toThrow();
    });

    test("toString escapes identifiers", () => {
        expect(new Table("users").toString()).toBe("users");
        expect(new Table("complex-table").toString()).toBe("⟨complex-table⟩");
    });

    test("equals", () => {
        const a = new Table("users");
        const b = new Table("users");
        const c = new Table("posts");
        expect(a.equals(b)).toBe(true);
        expect(a.equals(c)).toBe(false);
        expect(a.equals("users")).toBe(false);
    });

    test("name getter returns unescaped name", () => {
        const table = new Table("complex-table");
        expect(table.name).toBe("complex-table");
    });

    test("Table.of declares a record type and keeps the name", () => {
        const table = Table.of<{ name: string }>()("users");
        expect(table).toBeInstanceOf(Table);
        expect(table.name).toBe("users");
        expect(table.equals(new Table("users"))).toBe(true);
    });

    test("record type does not affect runtime equality", () => {
        const typed = new Table<{ name: string }>("users");
        expect(typed.equals(new Table("users"))).toBe(true);
        expect(typed.toString()).toBe("users");
    });
});

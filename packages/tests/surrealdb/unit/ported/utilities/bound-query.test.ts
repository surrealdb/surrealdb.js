/**
 * Ported from `packages/tests/surrealdb/unit/utilities/bound-query.test.ts` of 2.2.2.
 *
 * 2.2.2's `BoundQuery` changed in place when appended to, could be copied with its constructor,
 * and named an interpolated value from a counter for the whole program (`bind__1`). 3.0's is an
 * immutable value (decision 11): `append` returns a new query and leaves both parts as they
 * were, a copy is the value itself, so the copying constructor does not compile
 * (`typecheck/ported/bound-query.ts`), and a value's name is fixed by the whole query. So these
 * tests assert the name the text uses, not a number.
 */
import { describe, expect, test } from "bun:test";
import { BoundQuery, RecordId, surql } from "@surrealdb/effect";

/** The one binding whose name the text mentions as `$name` and whose value is `value`. */
const boundTo = (query: BoundQuery, value: unknown): string | undefined =>
    Object.entries(query.bindings).find(
        ([name, bound]) => bound === value && query.query.includes(["$", name].join("")),
    )?.[0];

describe("BoundQuery", () => {
    test("empty instance", () => {
        const query = new BoundQuery("");
        expect(query.query).toBe("");
        expect(query.bindings).toEqual({});
    });

    test("query only", () => {
        const query = new BoundQuery("SELECT * FROM table");
        expect(query.query).toBe("SELECT * FROM table");
        expect(query.bindings).toEqual({});
    });

    test("query and bindings", () => {
        const bindings = { id: 123, name: "test" };
        const query = new BoundQuery("SELECT * FROM $id WHERE name = $name", bindings);
        expect(query.query).toBe("SELECT * FROM $id WHERE name = $name");
        expect(query.bindings).toEqual(bindings);
    });

    test("appending gives a new query, and leaves both parts as they were", () => {
        const start = new BoundQuery("SELECT * FROM $id", { id: new RecordId("user", 123) });
        const where = new BoundQuery(" WHERE active = $value", { value: true });
        const query = start.append(where);
        expect(query.query).toBe("SELECT * FROM $id WHERE active = $value");
        expect(query.bindings).toMatchObject({ id: new RecordId("user", 123), value: true });
        expect(start.query).toBe("SELECT * FROM $id");
        expect(start.bindings).toEqual({ id: new RecordId("user", 123) });
        expect(where.query).toBe(" WHERE active = $value");
    });

    test("appending a template: the value is a binding under a name the text uses", () => {
        const start = new BoundQuery("SELECT * FROM $id", { id: new RecordId("user", 123) });
        const query = start.append(surql` WHERE active = ${true}`);
        const name = boundTo(query, true);
        expect(name).toBeDefined();
        expect(query.query).toBe(["SELECT * FROM $id WHERE active = $", name].join(""));
        expect(query.bindings).toMatchObject({ id: new RecordId("user", 123) });
    });

    test("the same pieces give the same text however many queries came before", () => {
        const make = () =>
            new BoundQuery("SELECT * FROM $id", { id: 1 }).append(surql` WHERE n = ${2}`);
        const first = make().query;
        for (let other = 0; other < 50; other++) surql`RETURN ${other}`.query;
        expect(make().query).toBe(first);
    });
});

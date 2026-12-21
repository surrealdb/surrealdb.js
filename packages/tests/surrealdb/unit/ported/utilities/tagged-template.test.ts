/**
 * Ported from `packages/tests/surrealdb/unit/utilities/tagged-template.test.ts` of 2.2.2, case by
 * case, through `surrealdb`. 2.2.2's snapshots are written out; its names began at
 * `bind__1` from a counter for the whole program, 3.0's at `bind__0` for each query (D26).
 *
 * What differs, case by case:
 *
 * - "query with expression" and "query with raw insertion": 2.2.2's `surql` wrote an `Expr` in
 *   the template as its text. 3.0's binds every value that is not a `BoundQuery`, so an
 *   expression is made a query first, with `expr`, and spliced in. An `Expr` given to `surql`
 *   itself is bound as a value, which the wire check refuses before anything is sent: the last
 *   case here shows it.
 * - "result type defaults to unknown[]" and "result type can be specified via type argument":
 *   3.0's `BoundQuery` has no type parameter: a query's answer is typed by the decoder given to
 *   the operation (decision 10). `typecheck/ported/bound-query.ts` has `typedTemplate`.
 * - "query with binding conflict throws": 3.0 never throws. Two bindings of one name with two
 *   values are kept in the query, and an operation refuses it with `SurrealEncodeError` before
 *   it is sent (`unit/ported/utilities/bound-query.test.ts`); here the query records the name.
 */
import { describe, expect, test } from "bun:test";
import { BoundQuery, eq, expr, raw, Surreal, surql, Table } from "@surrealdb/effect";
import { layer, TestTransport } from "@surrealdb/effect/testing";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

describe("Tagged template", () => {
    test("empty string", () => {
        const query = surql``;
        expect(query.query).toBe("");
        expect(query.bindings).toEqual({});
    });

    test("query with interpolation", () => {
        const table = new Table("table");
        const query = surql`SELECT * FROM ${table}`;
        expect(query.query).toBe("SELECT * FROM $bind__0");
        expect(query.bindings).toEqual({ bind__0: table });
    });

    test("query with expression, made a query with expr first", () => {
        const table = new Table("table");
        const where = Effect.runSync(expr(eq("foo", "bar")));
        const query = surql`SELECT * FROM ${table} WHERE ${where}`;
        expect(query.query).toBe("SELECT * FROM $bind__0 WHERE foo = $bind__1");
        expect(Object.keys(query.bindings)).toHaveLength(2);
        expect(query.bindings).toEqual({ bind__0: table, bind__1: "bar" });
    });

    test("query with raw insertion, made a query with expr first", () => {
        const table = new Table("table");
        const fields = Effect.runSync(expr(raw("(SELECT foo FROM ->has->bar)")));
        const query = surql`SELECT ${fields} FROM ${table}`;
        expect(query.query).toBe("SELECT (SELECT foo FROM ->has->bar) FROM $bind__0");
        expect(Object.keys(query.bindings)).toHaveLength(1);
    });

    test("query with embedded BoundQuery", () => {
        const username = "john";
        const byUserName = surql`username = ${username}`;
        const query = surql`SELECT * FROM user WHERE ${byUserName}`;
        expect(query.query).toBe("SELECT * FROM user WHERE username = $bind__0");
        expect(Object.keys(query.bindings)).toHaveLength(1);
        expect(Object.values(query.bindings)).toContain("john");
    });

    test("query with multiple embedded BoundQueries", () => {
        const fields = surql`id, username, email`;
        const username = "john";
        const byUserName = surql`username = ${username}`;
        const query = surql`SELECT ${fields} FROM user WHERE ${byUserName}`;
        expect(query.query).toBe("SELECT id, username, email FROM user WHERE username = $bind__0");
        expect(Object.keys(query.bindings)).toHaveLength(1);
        expect(Object.values(query.bindings)).toContain("john");
    });

    test("query with mixed BoundQuery and regular values", () => {
        const table = new Table("user");
        const limit = 10;
        const byUserName = surql`username = ${"john"}`;
        const query = surql`SELECT * FROM ${table} WHERE ${byUserName} LIMIT ${limit}`;
        expect(query.query).toBe("SELECT * FROM $bind__0 WHERE username = $bind__1 LIMIT $bind__2");
        expect(Object.keys(query.bindings)).toHaveLength(3);
        expect(Object.values(query.bindings)).toContainEqual(new Table("user"));
        expect(Object.values(query.bindings)).toContain("john");
        expect(Object.values(query.bindings)).toContain(10);
    });

    test("query with binding conflict is kept, not thrown, and names the binding", () => {
        const a = new BoundQuery("a = $x", { x: 1 });
        const b = new BoundQuery("b = $x", { x: 2 });
        const query = surql`${a} AND ${b}`;
        expect(query.query).toBe("a = $x AND b = $x");
        expect(query.conflicts).toEqual(["x"]);
    });

    test("an Expr given to surql itself is bound as a value, and refused before it is sent", async () => {
        const query = surql`SELECT * FROM person WHERE ${eq("foo", "bar")}`;
        expect(query.query).toBe("SELECT * FROM person WHERE $bind__0");
        const client = Layer.provideMerge(Surreal.layer(), layer());
        const outcome = await Effect.runPromise(
            Effect.scoped(
                Effect.provide(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const controls = yield* TestTransport;
                        const exit = yield* Effect.exit(db.query(query));
                        const sent = (yield* controls.received).filter(
                            (each) => each.call.method === "query",
                        );
                        return { exit, sent };
                    }),
                    client,
                ),
            ),
        );
        expect(Exit.isFailure(outcome.exit)).toBe(true);
        const error = Exit.findErrorOption(outcome.exit);
        expect(error._tag === "Some" ? error.value._tag : undefined).toBe("SurrealEncodeError");
        expect(outcome.sent).toEqual([]);
    });
});

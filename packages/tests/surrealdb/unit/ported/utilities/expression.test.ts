/**
 * Ported from `packages/tests/surrealdb/unit/utilities/expression.test.ts` of 2.2.2, case by
 * case, through `surrealdb`.
 *
 * Two things differ, and the cases say so where they meet them:
 *
 * - `expr` is an `Effect` of a `BoundQuery`, which fails with `SurrealExpressionError` rather
 *   than throw; each case runs it.
 * - 2.2.2 named each value from a counter for the whole program, reset before each test, so its
 *   snapshots read `$bind__1` onwards. 3.0 names a query's values when the query is read, from
 *   `bind__0`, so the same expression always gives the same text (defect D26). The texts below
 *   are 2.2.2's snapshots with each number one less.
 */
import { describe, expect, test } from "bun:test";
import { and, between, type ExprLike, eq, expr, inside, ne, not, or, raw } from "@surrealdb/effect";
import * as Effect from "effect/Effect";

const json = (expression: ExprLike) =>
    Effect.runSync(
        Effect.map(expr(expression), (query) => ({
            query: query.query,
            bindings: query.bindings,
        })),
    );

describe("expression", () => {
    test("empty", () => {
        expect(json(null)).toEqual({ query: "", bindings: {} });
    });

    test("equality", () => {
        expect(json(eq("foo", "bar"))).toEqual({
            query: "foo = $bind__0",
            bindings: { bind__0: "bar" },
        });
    });

    test("not equality", () => {
        expect(json(ne("foo", "bar"))).toEqual({
            query: "foo != $bind__0",
            bindings: { bind__0: "bar" },
        });
    });

    test("and", () => {
        expect(json(and(eq("foo", "bar"), eq("hello", "world"), eq("alpha", "beta")))).toEqual({
            query: "(foo = $bind__0 AND hello = $bind__1 AND alpha = $bind__2)",
            bindings: { bind__0: "bar", bind__1: "world", bind__2: "beta" },
        });
    });

    test("or", () => {
        expect(json(or(eq("foo", "bar"), eq("hello", "world"), eq("alpha", "beta")))).toEqual({
            query: "(foo = $bind__0 OR hello = $bind__1 OR alpha = $bind__2)",
            bindings: { bind__0: "bar", bind__1: "world", bind__2: "beta" },
        });
    });

    test("not", () => {
        expect(json(or(eq("foo", "bar"), not(eq("hello", "world"))))).toEqual({
            query: "(foo = $bind__0 OR NOT(hello = $bind__1))",
            bindings: { bind__0: "bar", bind__1: "world" },
        });
    });

    test("conditional", () => {
        const included = false;
        expect(
            json(or(eq("foo", "bar"), included && eq("hello", "world"), eq("alpha", "beta"))),
        ).toEqual({
            query: "(foo = $bind__0 OR alpha = $bind__1)",
            bindings: { bind__0: "bar", bind__1: "beta" },
        });
    });

    test("raw", () => {
        expect(json(and(eq("foo", "bar"), raw("(SELECT VALUE foo FROM ->has->bar)")))).toEqual({
            query: "(foo = $bind__0 AND (SELECT VALUE foo FROM ->has->bar))",
            bindings: { bind__0: "bar" },
        });
    });

    test("complex", () => {
        expect(
            json(
                and(
                    eq("hello", "world"),
                    eq("foo", "bar"),
                    or(inside("hello", ["hello"]), between("number", 1, 10)),
                ),
            ),
        ).toEqual({
            query: "(hello = $bind__0 AND foo = $bind__1 AND (hello INSIDE $bind__2 OR (number >= $bind__3 AND number <= $bind__4)))",
            bindings: {
                bind__0: "world",
                bind__1: "bar",
                bind__2: ["hello"],
                bind__3: 1,
                bind__4: 10,
            },
        });
    });

    test("the same expression gives the same text however many were made before it", () => {
        const first = json(and(eq("a", 1), eq("b", 2)));
        json(eq("other", 0));
        expect(json(and(eq("a", 1), eq("b", 2)))).toEqual(first);
    });
});

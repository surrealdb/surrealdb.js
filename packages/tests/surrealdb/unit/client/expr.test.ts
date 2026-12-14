/**
 * Expressions, ported from 2.2.2 `utils/expr.ts`. The types are compared with the target in
 * `typecheck/client/expr.ts`; these cover what a type cannot:
 *
 * - a property of pure code: whatever values two expressions hold, the query they make together
 *   names each value once and never gives one name two values (defect D26 of 2.2.2);
 * - the text each operator writes, as 2.2.2 wrote it;
 * - an expression that cannot be written fails `expr` with `SurrealExpressionError`, and one that
 *   throws is caught there, so nothing throws.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import fc from "fast-check";
import { surql } from "../../../../sdk/src/BoundQuery.ts";
import {
    and,
    between,
    contains,
    containsAll,
    containsAny,
    containsNone,
    eeq,
    eq,
    expr,
    gt,
    gte,
    inside,
    intersects,
    knn,
    lt,
    lte,
    matches,
    ne,
    not,
    or,
    outside,
    raw,
} from "../../../../sdk/src/Expr.ts";

const text = (expression: Parameters<typeof expr>[0]) =>
    Effect.runSync(Effect.map(expr(expression), (query) => [query.query, query.bindings] as const));

const failureOf = (expression: Parameters<typeof expr>[0]) => {
    const exit = Effect.runSyncExit(expr(expression));
    if (Exit.isSuccess(exit)) throw new Error("expected a failure");
    const found = Cause.findErrorOption(exit.cause);
    if (found._tag === "None") throw new Error(Cause.pretty(exit.cause));
    return found.value;
};

describe("the text of each operator", () => {
    test("a comparison names its value", () => {
        expect(text(eq("age", 36))).toEqual(["age = $bind__0", { bind__0: 36 }]);
        expect(text(contains("tags", "a"))).toEqual(["tags CONTAINS $bind__0", { bind__0: "a" }]);
    });

    test.each([
        ["eq", eq, "="],
        ["eeq", eeq, "=="],
        ["ne", ne, "!="],
        ["gt", gt, ">"],
        ["gte", gte, ">="],
        ["lt", lt, "<"],
        ["lte", lte, "<="],
        ["contains", contains, "CONTAINS"],
        ["containsAny", containsAny, "CONTAINSANY"],
        ["containsAll", containsAll, "CONTAINSALL"],
        ["containsNone", containsNone, "CONTAINSNONE"],
        ["inside", inside, "INSIDE"],
        ["outside", outside, "OUTSIDE"],
        ["intersects", intersects, "INTERSECTS"],
    ] as const)(
        "%s writes `field %s value` as 2.2.2 did, the value bound",
        (_name, operator, word) => {
            const value = { type: "Point", coordinates: [1, 2] };
            expect(text(operator("place", value))).toEqual([
                `place ${word} $bind__0`,
                { bind__0: value },
            ]);
        },
    );

    test("and, or and not join what writes something, and drop what does not", () => {
        expect(text(and(eq("a", 1), false, gt("b", 2)))[0]).toBe("(a = $bind__0 AND b > $bind__1)");
        expect(text(or(eq("a", 1), eq("b", 2)))).toEqual([
            "(a = $bind__0 OR b = $bind__1)",
            { bind__0: 1, bind__1: 2 },
        ]);
        expect(text(or(eq("a", 1)))[0]).toBe("a = $bind__0");
        expect(text(and(null, undefined))[0]).toBe("");
        expect(text(not(eq("a", 1)))[0]).toBe("NOT(a = $bind__0)");
        expect(text(not(false))[0]).toBe("");
    });

    test("between, matches and knn", () => {
        expect(text(between("age", 1, 9))).toEqual([
            "(age >= $bind__0 AND age <= $bind__1)",
            { bind__0: 1, bind__1: 9 },
        ]);
        expect(text(matches("body", "word"))[0]).toBe("body @@ $bind__0");
        expect(text(matches("body", "word", 1))[0]).toBe("body @1@ $bind__0");
        // A reference that is not an integer is not written, as in 2.2.2: no `@1.5@` to refuse.
        expect(text(matches("body", "word", 1.5))[0]).toBe("body @@ $bind__0");
        expect(text(knn("v", [1, 2], 3))[0]).toBe("v <|3|> $bind__0");
        expect(text(knn("v", [1, 2], 3, "COSINE"))[0]).toBe("v <|3,COSINE|> $bind__0");
    });

    test("raw writes its text as it is, and nothing is bound", () => {
        expect(text(and(raw("time::now() > created"), eq("a", 1)))).toEqual([
            "(time::now() > created AND a = $bind__0)",
            { bind__0: 1 },
        ]);
    });
});

describe("an expression that cannot be written", () => {
    test("knn with a count that is not an integer, or a metric that is not a word", () => {
        expect(failureOf(knn("v", [1], 1.5))).toMatchObject({
            _tag: "SurrealExpressionError",
            reason: "neighbors must be an integer",
        });
        expect(failureOf(knn("v", [1], 2, "a; REMOVE NS x"))).toMatchObject({
            _tag: "SurrealExpressionError",
            reason: "metric is invalid",
        });
    });

    test("an expression that throws fails expr, and does not throw", () => {
        const cause = new Error("boom");
        const throwing = {
            toSQL: () => {
                throw cause;
            },
        };
        expect(failureOf(throwing)).toMatchObject({
            _tag: "SurrealExpressionError",
            reason: "threw",
            cause,
        });
    });
});

describe("bindings never collide (D26)", () => {
    test("two expressions in one query each keep their own values", () => {
        fc.assert(
            fc.property(
                fc.array(fc.anything(), { minLength: 1, maxLength: 6 }),
                fc.array(fc.anything(), { minLength: 1, maxLength: 6 }),
                (left, right) => {
                    const one = Effect.runSync(expr(and(...left.map((v, i) => eq(`l${i}`, v)))));
                    const two = Effect.runSync(expr(and(...right.map((v, i) => eq(`r${i}`, v)))));
                    const whole = surql`SELECT * FROM t WHERE ${one} OR ${two}`;
                    expect(whole.conflicts).toEqual([]);
                    // Every value appears under exactly one name, in the order written.
                    const values = [...left, ...right];
                    const names = [...whole.query.matchAll(/\$(bind__\d+)/g)].map((m) => m[1]);
                    expect(names).toHaveLength(values.length);
                    expect(new Set(names).size).toBe(values.length);
                    names.forEach((name, index) => {
                        expect(Object.is(whole.bindings[name ?? ""], values[index])).toBe(true);
                    });
                },
            ),
        );
    });
});

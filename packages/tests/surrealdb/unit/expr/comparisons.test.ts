/**
 * The text of every comparison helper of `surrealdb`, as 2.2.2 `utils/expr.ts` wrote it:
 * `field <operator> $binding`, the value a binding and never text.
 *
 * The table is exhaustive by type: `ComparisonName` (`typecheck/expr/comparisons.ts`, with its
 * negative tests) is every export of the entry whose type is exactly a comparison,
 * `(field: string, value: unknown) => Expr`, and the table must have one entry for each, no more
 * and no fewer. So a comparison added to the entry without a case here
 * does not compile, and nor does a case for one that was removed.
 */
import { describe, expect, test } from "bun:test";
import {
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
    lt,
    lte,
    ne,
    outside,
} from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import type { Comparison, ComparisonName } from "../../typecheck/expr/comparisons.ts";

/** Each comparison, by its name, and the operator it writes. */
const cases: { readonly [Name in ComparisonName]: readonly [Comparison, string] } = {
    eq: [eq, "="],
    eeq: [eeq, "=="],
    ne: [ne, "!="],
    gt: [gt, ">"],
    gte: [gte, ">="],
    lt: [lt, "<"],
    lte: [lte, "<="],
    contains: [contains, "CONTAINS"],
    containsAny: [containsAny, "CONTAINSANY"],
    containsAll: [containsAll, "CONTAINSALL"],
    containsNone: [containsNone, "CONTAINSNONE"],
    inside: [inside, "INSIDE"],
    outside: [outside, "OUTSIDE"],
    intersects: [intersects, "INTERSECTS"],
};

const names = (Object.keys(cases) as ReadonlyArray<ComparisonName>).toSorted(); // type assertion: `Object.keys` answers `string[]` for any object; these are the keys of a value of the mapped type above, which has no other

const written = (name: ComparisonName, field: string, value: unknown) =>
    Effect.runSync(
        Effect.map(expr(cases[name][0](field, value)), (query) => ({
            text: query.query,
            bindings: query.bindings,
        })),
    );

describe("the text each comparison writes", () => {
    test("the table names fourteen comparisons, the nine without a test before among them", () => {
        const expected: ReadonlyArray<ComparisonName> = [
            "containsAll",
            "containsAny",
            "containsNone",
            "contains",
            "eeq",
            "eq",
            "gt",
            "gte",
            "inside",
            "intersects",
            "lt",
            "lte",
            "ne",
            "outside",
        ];
        expect(names).toEqual(expected.toSorted());
    });

    test.each(names)("%s writes `field <operator> $binding`, and binds its value", (name) => {
        const value = { nested: [1, "two"] };
        expect(written(name, "score", value)).toEqual({
            text: `score ${cases[name][1]} $bind__0`,
            bindings: { bind__0: value },
        });
    });

    test.each(names)("%s never writes its value as text", (name) => {
        const value = "1; DELETE person";
        const { text, bindings } = written(name, "name", value);
        expect(text).not.toContain(value);
        expect(Object.values(bindings)).toEqual([value]);
    });
});

/**
 * The comparisons of `surrealdb`, found by type, so that `unit/expr/comparisons.test.ts`
 * tests the text of each one: a comparison added to the entry without a case there does not
 * compile, nor does a case for one that is not a comparison. Nothing here runs.
 */
import type * as Next from "@surrealdb/effect";

/** The type of a comparison helper: `field <operator> $value`. */
export type Comparison = (field: string, value: unknown) => Next.Expr;
type Entry = typeof Next;

/** The names of the entry's exports whose type is exactly a comparison. */
export type ComparisonName = {
    readonly [Name in keyof Entry]: Entry[Name] extends Comparison
        ? Comparison extends Entry[Name]
            ? Name
            : never
        : never;
}[keyof Entry];

/** One entry for each comparison, no more and no fewer. */
export type ComparisonTable = { readonly [Name in ComparisonName]: string };

// Exactly the fourteen comparison helpers; `between`, `matches`, `knn` and `raw` are not.
export const fourteen: [ComparisonName] extends [
    | "eq"
    | "eeq"
    | "ne"
    | "gt"
    | "gte"
    | "lt"
    | "lte"
    | "contains"
    | "containsAny"
    | "containsAll"
    | "containsNone"
    | "inside"
    | "outside"
    | "intersects",
]
    ? true
    : false = true;
export const noneMissing: "between" | "matches" | "knn" | "raw" extends ComparisonName
    ? false
    : true = true;

// @ts-expect-error a table that leaves out a comparison does not compile
export const missing: ComparisonTable = {
    eq: "=",
    eeq: "==",
    ne: "!=",
    gt: ">",
    gte: ">=",
    lt: "<",
    lte: "<=",
    contains: "CONTAINS",
    containsAny: "CONTAINSANY",
    containsAll: "CONTAINSALL",
    containsNone: "CONTAINSNONE",
    inside: "INSIDE",
    outside: "OUTSIDE",
};

export const extra: ComparisonTable = {
    eq: "=",
    eeq: "==",
    ne: "!=",
    gt: ">",
    gte: ">=",
    lt: "<",
    lte: "<=",
    contains: "CONTAINS",
    containsAny: "CONTAINSANY",
    containsAll: "CONTAINSALL",
    containsNone: "CONTAINSNONE",
    inside: "INSIDE",
    outside: "OUTSIDE",
    intersects: "INTERSECTS",
    // @ts-expect-error a case for an export that is not a comparison does not compile
    between: "BETWEEN",
};

/**
 * Expressions, against the target. Nothing here runs.
 *
 * `expr` fails with exactly `SurrealExpressionError` and needs nothing; each operator has the
 * target's type; an expression written for 2.x, with only `def` in its context, still fits.
 */

import {
    and,
    type BoundQuery,
    type Connection,
    type Expr,
    type ExprCtx,
    eq,
    expr,
    type knn,
    raw,
    type SurrealExpressionError,
    surql,
} from "@surrealdb/effect";
import { Effect, type Types } from "effect";

/** What `expr` gives, read from its type, so no value of it is declared here. */
type Made = ReturnType<typeof expr>;
/** Each operator gives an expression that `expr` takes. */
export const operators: Parameters<typeof expr>[0] = and(eq("age", 36), raw("true"));

export const exact: {
    readonly answer: Types.Equals<Effect.Success<Made>, BoundQuery>;
    readonly error: Types.Equals<Effect.Error<Made>, SurrealExpressionError>;
    readonly needs: Types.Equals<Effect.Services<Made>, never>;
    // As the target declared them before the switch deleted it.
    readonly ctx: Types.Equals<keyof ExprCtx, "def" | "fail">;
    readonly knn: Types.Equals<
        Parameters<typeof knn>,
        Parameters<
            (
                field: string,
                value: unknown,
                neighbors: number,
                metricOrEf?: string | number,
            ) => unknown
        >
    >;
    readonly error_fields: Types.Equals<
        [
            SurrealExpressionError["reason"],
            SurrealExpressionError["cause"],
            SurrealExpressionError["_tag"],
        ],
        [string, unknown, "SurrealExpressionError"]
    >;
} = { answer: true, error: true, needs: true, ctx: true, knn: true, error_fields: true };

/** An expression of 2.x, which knows `def` alone, still fits. */
export const older: Expr = {
    toSQL: (ctx: { readonly def: (value: unknown) => string }) => `a = ${ctx.def(1)}`,
};

declare const db: Connection;

// @ts-expect-error `expr` gives an Effect: its BoundQuery is had by running it, not by passing it
export const unrun = db.query(expr(eq("a", 1)));

// @ts-expect-error a plain string is not an expression: raw text is written with `raw`
export const text = and("a = 1");

// @ts-expect-error an expression is not a query: it is made one with `expr`
export const asQuery = db.query(eq("a", 1));

/** Run, its query is spliced into another whole. */
export const spliced: Effect.Effect<BoundQuery, SurrealExpressionError> = Effect.map(
    expr(eq("a", 1)),
    (where) => surql`SELECT * FROM t WHERE ${where}`,
);

/**
 * Expressions: conditions written as values, ported from 2.2.2 `utils/expr.ts`.
 *
 * An `Expr` is structural, `{ toSQL(ctx) }`, as in 2.2.2, so an expression a library wrote for 2.x
 * still fits. `expr` turns one into a `BoundQuery`, which `surql` splices into a query whole:
 *
 * ```ts
 * const where = yield* expr(and(eq("age", 36), gt("score", 10)));
 * yield* db.query(surql`SELECT * FROM person WHERE ${where}`);
 * ```
 *
 * Every value an expression names with `ctx.def` is a binding, never text, and is named when the
 * query is read: two expressions in one query never collide. 2.2.2 named each from a counter for
 * the whole program (defect D26). Values are the only part that is bound. Two parts are written
 * as text: what `raw` is given, and the field each operator compares, as in 2.2.2. A field is the
 * caller's own SurrealQL, a name or a path such as `address.city`, and is not checked, so text
 * from outside must never be passed as a field.
 *
 * An expression that cannot be written fails `expr` with `SurrealExpressionError`, before
 * anything is sent: an expression of the SDK's says so with `ctx.fail`, and one that throws is
 * caught there. Nothing here throws.
 */
import * as Effect from "effect/Effect";
import { type BoundQuery, surql } from "./BoundQuery.ts";
import { SurrealExpressionError } from "./errors.ts";

/** What an expression writes its values and its failures with. */
export interface ExprCtx {
    /** Names a value as a binding, and gives the text that stands for it. */
    readonly def: (value: unknown) => string;
    /**
     * Says the expression cannot be written. `expr` then fails with `SurrealExpressionError`. It
     * gives an empty text, so an expression can return what it gives.
     */
    readonly fail?: (reason: string) => string;
}

/** An expression: a function that writes SurrealQL, its values as bindings. */
export interface Expr {
    readonly toSQL: (ctx: ExprCtx) => string;
}

/** An expression, or nothing: `false`, `null` and `undefined` write nothing, as in 2.2.2. */
export type ExprLike = Expr | null | undefined | false;

/** Writes an expression that may be nothing. */
const write = (expression: ExprLike, ctx: ExprCtx): string =>
    expression ? expression.toSQL(ctx) : "";

/** Says an expression cannot be written. */
const failed = (ctx: ExprCtx, reason: string): string => (ctx.fail ? ctx.fail(reason) : "");

/**
 * Makes a `BoundQuery` of an expression. Each value is held apart from the text while it is
 * written, by a mark that holds a nonce, and becomes an interpolated value of the query, as
 * `surql` makes them.
 */
export const expr = (expression: ExprLike): Effect.Effect<BoundQuery, SurrealExpressionError> =>
    Effect.suspend(() => {
        const nonce = crypto.randomUUID();
        const values: Array<unknown> = [];
        const reasons: Array<string> = [];
        const ctx: ExprCtx = {
            def: (value) => {
                values.push(value);
                return `\u0000${nonce}:${values.length - 1}\u0000`;
            },
            fail: (reason) => {
                reasons.push(reason);
                return "";
            },
        };
        let text: string;
        try {
            text = write(expression, ctx);
        } catch (cause) {
            // An expression is the caller's code, and may throw: its failure is a value here.
            return Effect.fail(new SurrealExpressionError({ reason: "threw", cause }));
        }
        const [reason] = reasons;
        if (reason !== undefined) {
            return Effect.fail(new SurrealExpressionError({ reason, cause: undefined }));
        }
        const strings: Array<string> = [];
        const ordered: Array<unknown> = [];
        const mark = new RegExp(`\\u0000${nonce}:(\\d+)\\u0000`, "g");
        let from = 0;
        for (const found of text.matchAll(mark)) {
            strings.push(text.slice(from, found.index));
            ordered.push(values[Number(found[1])]);
            from = found.index + found[0].length;
        }
        strings.push(text.slice(from));
        const template = Object.assign(strings, { raw: strings });
        return Effect.succeed(surql(template, ...ordered));
    });

/**
 * Raw SurrealQL, written as it is given. Use it only where no other operator fits: text written
 * here is not a binding, and text from outside can change the query.
 */
export const raw = (text: string): Expr => ({ toSQL: () => text });

/** A comparison of a field with a value: the value a binding, the field written as it is given. */
const compare =
    (operator: string) =>
    (field: string, value: unknown): Expr => ({
        toSQL: (ctx) => `${field} ${operator} ${ctx.def(value)}`,
    });

/** `field = value` */
export const eq = compare("=");
/** `field == value`: exact equality. */
export const eeq = compare("==");
/** `field != value` */
export const ne = compare("!=");
/** `field > value` */
export const gt = compare(">");
/** `field >= value` */
export const gte = compare(">=");
/** `field < value` */
export const lt = compare("<");
/** `field <= value` */
export const lte = compare("<=");
/** `field CONTAINS value` */
export const contains = compare("CONTAINS");
/** `field CONTAINSANY value` */
export const containsAny = compare("CONTAINSANY");
/** `field CONTAINSALL value` */
export const containsAll = compare("CONTAINSALL");
/** `field CONTAINSNONE value` */
export const containsNone = compare("CONTAINSNONE");
/** `field INSIDE value` */
export const inside = compare("INSIDE");
/** `field OUTSIDE geometry` */
export const outside = compare("OUTSIDE");
/** `field INTERSECTS geometry` */
export const intersects = compare("INTERSECTS");

/** A full-text match, `field @@ query`, or `field @ref@ query` with a reference number. */
export const matches = (field: string, query: string, ref?: number): Expr => ({
    toSQL: (ctx) => `${field} ${Number.isInteger(ref) ? `@${ref}@` : "@@"} ${ctx.def(query)}`,
});

/**
 * A nearest-neighbour search, `field <|n|> value`, `field <|n,metric|> value` or
 * `field <|n,ef|> value`. A count that is not an integer, or a metric that is not a word, cannot
 * be written.
 */
export const knn = (
    field: string,
    value: unknown,
    neighbors: number,
    metricOrEf?: string | number,
): Expr => ({
    toSQL: (ctx) => {
        if (!Number.isInteger(neighbors)) return failed(ctx, "neighbors must be an integer");
        if (
            metricOrEf !== undefined &&
            !Number.isInteger(metricOrEf) &&
            !/^\w+$/.test(String(metricOrEf))
        ) {
            return failed(ctx, "metric is invalid");
        }
        const extra = metricOrEf === undefined ? "" : `,${metricOrEf}`;
        return `${field} <|${neighbors}${extra}|> ${ctx.def(value)}`;
    },
});

/** Joins expressions; nothing is left out but what writes nothing. */
const join =
    (operator: "AND" | "OR") =>
    (...expressions: ReadonlyArray<ExprLike>): Expr => ({
        toSQL: (ctx) => {
            const parts = expressions.map((each) => write(each, ctx)).filter((part) => part !== "");
            if (parts.length === 0) return "";
            if (parts.length === 1) return parts[0] ?? "";
            return `(${parts.join(` ${operator} `)})`;
        },
    });

/** Every expression holds. */
export const and = join("AND");
/** At least one expression holds. */
export const or = join("OR");

/** The expression does not hold. Nothing, when it writes nothing. */
export const not = (expression: ExprLike): Expr => ({
    toSQL: (ctx) => {
        const text = write(expression, ctx);
        return text === "" ? "" : `NOT(${text})`;
    },
});

/** `low <= field <= high`, as `and(gte(field, low), lte(field, high))`. */
export const between = (field: string, low: unknown, high: unknown): Expr => ({
    toSQL: (ctx) => and(gte(field, low), lte(field, high)).toSQL(ctx),
});

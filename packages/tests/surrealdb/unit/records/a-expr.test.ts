/**
 * What `ExprCtx` gives an expression of the caller's own, the rows of `ExprCtx`, `Expr` and
 * `ExprLike` in `v3/PARITY.md`: `def` names a value as a binding, `fail` says the expression
 * cannot be written, and `expr` then fails with `SurrealExpressionError` with that reason.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { and, type Expr, expr } from "../../../../sdk/src/Expr.ts";

describe("ExprCtx, given to an expression of the caller's own", () => {
    test("def names each value as a binding, and the text is the expression's", () => {
        const between: Expr = {
            toSQL: (ctx) => `age IN ${ctx.def(1)}..${ctx.def(9)}`,
        };
        const query = Effect.runSync(expr(and(between, false)));
        expect([query.query, query.bindings]).toEqual([
            "age IN $bind__0..$bind__1",
            { bind__0: 1, bind__1: 9 },
        ]);
    });

    test("fail makes expr fail with SurrealExpressionError and its reason, and nothing throws", () => {
        const refusing: Expr = {
            toSQL: (ctx) => ctx.fail?.("a field must be named") ?? "unreachable",
        };
        const exit = Effect.runSyncExit(expr(and(refusing)));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isSuccess(exit)) return;
        const found = Cause.findErrorOption(exit.cause);
        expect(found._tag === "Some" ? found.value : undefined).toMatchObject({
            _tag: "SurrealExpressionError",
            reason: "a field must be named",
        });
    });
});

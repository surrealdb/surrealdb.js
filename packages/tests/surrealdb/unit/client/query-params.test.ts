/**
 * `queryParams` (ruling 18), as 2.2.2's (`internal/trace.ts:159`): the text and the bindings, and
 * the trace option only for a `query` that asks for one. A pure function of its input, so example
 * tests.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { BoundQuery, queryParams, surql } from "../../../../sdk/src/index.ts";

const params = (...args: Parameters<typeof queryParams>) => Effect.runSync(queryParams(...args));

describe("queryParams", () => {
    test("a call with no options sends the text and the bindings alone", () => {
        expect(params(new BoundQuery("RETURN $a", { a: 1 }), "query")).toEqual([
            "RETURN $a",
            { a: 1 },
        ]);
        expect(params("RETURN 1", "query", { trace: [] })).toEqual(["RETURN 1", {}]);
    });

    test("a query that asks for a trace sends it as the call's options", () => {
        expect(params("SELECT ->knows FROM $a", "query", { trace: ["relations"] })).toEqual([
            "SELECT ->knows FROM $a",
            {},
            { trace: ["relations"] },
        ]);
    });

    test("gql takes no trace, and sends none", () => {
        expect(params("MATCH (p) RETURN p", "gql", { trace: ["relations"] })).toEqual([
            "MATCH (p) RETURN p",
            {},
        ]);
    });

    test("a surql value is a binding, and a name bound to two values is refused", () => {
        const [text, bindings] = params(surql`RETURN ${5}`, "query");
        expect(Object.values(Object(bindings))).toEqual([5]);
        expect(String(text)).toMatch(/^RETURN \$/);
        const exit = Effect.runSyncExit(
            queryParams(
                new BoundQuery("RETURN $n", { n: 1 }).append(new BoundQuery(" + $n", { n: 2 })),
                "query",
            ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
    });
});

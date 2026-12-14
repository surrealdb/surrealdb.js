/**
 * Ruling 11 of the second review: the list form of `query`, as 2.2.2's `query([...])`
 * (`internal/compose-queries.ts`). What is sent is a pure function of the list, so example tests
 * on the scripted transport, reading the one call it was given.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { BoundQuery, surql } from "../../../../sdk/src/BoundQuery.ts";
import { queryable, runOn } from "../../../../sdk/src/Query.ts";
import type { Route } from "../../../../sdk/src/Route.ts";
import { ok, scripted } from "./scripted.ts";
import { runUntyped } from "./untyped.ts";

const routeOn = (transport: Route["transport"]): Route => ({
    transport,
    session: undefined,
    transaction: undefined,
    admit: Effect.void,
});

const client = () => {
    const script = scripted((call) => {
        const text = String(call.params[0]);
        // One result for each statement, as the server answers: a `;` alone ends nothing.
        const statements = text.split(";").filter((part) => part.trim() !== "");
        return Effect.succeed(statements.map((_, index) => ok(index)));
    });
    const route = routeOn(script.transport);
    return { db: { ...queryable<never>(route), run: runOn(route) }, calls: script.calls };
};

/** The tag of the failure, and its `path` and `cause`. */
const refusal = (exit: Exit.Exit<unknown, unknown>) => {
    const found = Exit.findErrorOption(exit);
    if (found._tag === "None") return "no error";
    const error = found.value;
    return {
        tag: Reflect.get(Object(error), "_tag"),
        path: Reflect.get(Object(error), "path"),
        cause: Reflect.get(Object(error), "cause"),
    };
};

describe("query with a list of queries (ruling 11, 2.2.2 query([...]))", () => {
    test("texts and bound queries are one request, each on a line of its own, each statement in its place", async () => {
        const { db, calls } = client();
        const results = await Effect.runPromise(
            db.query([
                "RETURN 0 -- a comment at the end",
                surql`RETURN ${1}`,
                new BoundQuery("RETURN $two", { two: 2 }),
            ]),
        );
        expect(calls).toHaveLength(1);
        const [text, bindings] = calls[0]?.params ?? [];
        expect(String(text).split("\n;\n")).toHaveLength(3);
        expect(String(text).startsWith("RETURN 0 -- a comment at the end\n;\nRETURN $")).toBe(true);
        expect(String(text).endsWith("\n;\nRETURN $two")).toBe(true);
        expect(Object.values(Object(bindings)).sort()).toEqual([1, 2]);
        expect(Reflect.get(Object(bindings), "two")).toBe(2);
        expect(results).toEqual([0, 1, 2]);
    });

    test("two surql templates never share a name", async () => {
        const { db, calls } = client();
        await Effect.runPromise(db.query([surql`RETURN ${"a"}`, surql`RETURN ${"b"}`]));
        expect(Object.values(Object(calls[0]?.params[1])).sort()).toEqual(["a", "b"]);
    });

    test("an empty input is refused, naming its place, and nothing is sent", async () => {
        const { db, calls } = client();
        const exit = await Effect.runPromiseExit(db.query(["RETURN 1", "  \n", "RETURN 2"]));
        expect(refusal(exit)).toEqual({
            tag: "SurrealEncodeError",
            path: "queries.1",
            cause: { reason: "empty-query" },
        });
        expect(calls).toHaveLength(0);
    });

    test("a name two inputs bind to different values is refused, and nothing is sent", async () => {
        const { db, calls } = client();
        const exit = await Effect.runPromiseExit(
            db.query([
                new BoundQuery("RETURN $n", { n: 1 }),
                new BoundQuery("RETURN $n", { n: 2 }),
            ]),
        );
        expect(refusal(exit)).toMatchObject({
            tag: "SurrealEncodeError",
            cause: { reason: "binding-conflict", name: "n" },
        });
        expect(calls).toHaveLength(0);
    });

    test("one text is sent as it is", async () => {
        const { db, calls } = client();
        await Effect.runPromise(db.query("RETURN 1"));
        expect(calls[0]?.params[0]).toBe("RETURN 1");
    });

    test("a caller without the types who passes a list to queryAnswers is refused, unsent, and nothing throws", async () => {
        const { db, calls } = client();
        const made: unknown = Reflect.apply(db.queryAnswers, db, [["RETURN 1", "RETURN 2"]]);
        const exit = await runUntyped(made);
        expect(exit === undefined ? "not an effect" : refusal(exit)).toEqual({
            tag: "SurrealEncodeError",
            path: "query",
            cause: { reason: "not-a-query" },
        });
        expect(calls).toHaveLength(0);
    });

    test("2.2.2's run(name, version, args) from a caller without the types is refused, unsent", async () => {
        const { db, calls } = client();
        const made: unknown = Reflect.apply(db.run, db, ["ml::m", "1.0.0", [1]]);
        const exit = await runUntyped(made);
        expect(exit === undefined ? "not an effect" : refusal(exit)).toMatchObject({
            tag: "SurrealEncodeError",
            path: "args",
            cause: { reason: "not-a-list" },
        });
        expect(calls).toHaveLength(0);
    });
});

/**
 * The `LIVE SELECT` that `live` builds from its options, as 2.2.2's `ManagedLivePromise` built it
 * with `diff`, `fields`, `value`, `where` and `fetch` (`sdk/src/query/live.ts`); and the buffer
 * the caller chose, which the transport is given too. That a selection is one of three, names at
 * least one field and that a condition is a query, never text, is proved by type in
 * `typecheck/client/live.ts`. Here: the text and the bindings, which only running can show.
 */
import { describe, expect, test } from "bun:test";
import { RecordId, Table } from "@surrealdb/sqon";
import { Effect } from "effect";
import { BoundQuery, render, surql } from "../../../../sdk/src/BoundQuery.ts";
import { expr, gt } from "../../../../sdk/src/Expr.ts";
import { SurrealEncodeError } from "../../../../sdk/src/errors.ts";
import { type LiveQueryFields, liveSelect } from "../../../../sdk/src/Live.ts";
import { closed, isLive, person, setup, thenEnd } from "./live-fakes.ts";

const person1 = new RecordId("person", 1);

/** The text and the bindings of the `LIVE SELECT` of `what` with `fields`. */
const built = (what: Table | RecordId, fields?: LiveQueryFields) =>
    Effect.runSync(render(liveSelect(what, fields)));

describe("what live builds", () => {
    test("every field of every record of a table, by default", () => {
        expect(built(person)).toStrictEqual({
            query: "LIVE SELECT * FROM $bind__0",
            bindings: { bind__0: person },
        });
    });

    test("one record, through its table", () => {
        expect(built(person1)).toStrictEqual({
            query: "LIVE SELECT * FROM $bind__0 WHERE id = $bind__1",
            bindings: { bind__0: new Table("person"), bind__1: person1 },
        });
    });

    test("the patches of each change, with diff", () => {
        expect(built(person, { select: "diff" }).query).toBe("LIVE SELECT DIFF FROM $bind__0");
    });

    test("the named fields, each name a binding", () => {
        expect(built(person, { select: { fields: ["name", "age"] } })).toStrictEqual({
            query: "LIVE SELECT type::fields($bind__0) FROM $bind__1",
            bindings: { bind__0: ["name", "age"], bind__1: person },
        });
    });

    test("one field's value, its name a binding", () => {
        expect(built(person, { select: { value: "name" } })).toStrictEqual({
            query: "LIVE SELECT VALUE type::field($bind__0) FROM $bind__1",
            bindings: { bind__0: "name", bind__1: person },
        });
    });

    test("a condition from expr, its values bindings", () => {
        const where = Effect.runSync(expr(gt("age", 18)));
        const { query, bindings } = built(person, { where });
        expect(query).toBe("LIVE SELECT * FROM $bind__0 WHERE (age > $bind__1)");
        expect(bindings).toStrictEqual({ bind__0: person, bind__1: 18 });
    });

    test("a condition on one record holds beside its id", () => {
        const { query } = built(person1, { where: surql`age > ${18}` });
        expect(query).toBe("LIVE SELECT * FROM $bind__0 WHERE id = $bind__1 AND (age > $bind__2)");
    });

    test("the links to fetch, as one binding, after the condition", () => {
        const { query, bindings } = built(person, {
            where: surql`age > ${18}`,
            fetch: ["friends", "pets"],
        });
        expect(query).toBe(
            "LIVE SELECT * FROM $bind__0 WHERE (age > $bind__1) FETCH type::fields($bind__2)",
        );
        expect(bindings.bind__2).toStrictEqual(["friends", "pets"]);
    });
});

describe("live sends what it built, and registers it again the same", () => {
    test("the options reach the LIVE SELECT that is sent", async () => {
        const { transport, operations, provide } = setup([thenEnd([], closed("killed"))]);
        await Effect.runPromise(
            provide(operations.live(person, { select: { value: "name" }, fetch: ["friends"] })),
        );
        const [sent] = transport.calls.filter(isLive);
        expect(sent?.params[0]).toBe(
            "LIVE SELECT VALUE type::field($bind__0) FROM $bind__1 FETCH type::fields($bind__2)",
        );
    });

    test("a restart registers the same selection again", async () => {
        const { transport, operations, provide } = setup([
            thenEnd([], closed("disconnected")),
            thenEnd([], closed("killed")),
        ]);
        await Effect.runPromise(
            provide(
                Effect.gen(function* () {
                    yield* operations.live(person, { select: "diff", restart: true });
                    // The reader registers again, in the scope, once the connection ended.
                    while (transport.calls.filter(isLive).length < 2) yield* Effect.yieldNow;
                }),
            ),
        );
        const registrations = transport.calls.filter(isLive).map((call) => call.params[0]);
        expect(registrations).toStrictEqual([
            "LIVE SELECT DIFF FROM $bind__0",
            "LIVE SELECT DIFF FROM $bind__0",
        ]);
    });
});

describe("the buffer the caller chose is the transport's too", () => {
    test("the default, 1,024 under fail", async () => {
        const { live, operations, provide } = setup([thenEnd([], closed("killed"))]);
        await Effect.runPromise(provide(operations.live(person)));
        expect(live.buffers).toStrictEqual([{ capacity: 1024, strategy: "fail" }]);
    });

    test("a capacity and a strategy of the caller's", async () => {
        const { live, operations, provide } = setup([thenEnd([], closed("killed"))]);
        await Effect.runPromise(
            provide(operations.live(person, { buffer: { capacity: 4096, strategy: "sliding" } })),
        );
        expect(live.buffers).toStrictEqual([{ capacity: 4096, strategy: "sliding" }]);
    });
});

describe("a condition is checked as every query is (N11)", () => {
    test("a where that binds one name to two values fails live with SurrealEncodeError, and nothing is sent", async () => {
        const { transport, operations, provide } = setup([thenEnd([], closed("killed"))]);
        const where = new BoundQuery("score >= $limit", { limit: 1 }).append(
            new BoundQuery(" AND score <= $limit", { limit: 2 }),
        );
        const error = await Effect.runPromise(
            Effect.flip(provide(operations.live(person, { where }))),
        );
        expect(error).toStrictEqual(
            new SurrealEncodeError({
                path: "bindings.limit",
                cause: { reason: "binding-conflict", name: "limit" },
            }),
        );
        expect(transport.calls).toStrictEqual([]);
    });
});

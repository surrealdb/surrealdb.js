/**
 * The clauses of the record operations that `unit/client/operations.test.ts` does not write:
 * each way of writing a record on `update` and `upsert`, their condition and output, and
 * `serverTimeout` on every statement that takes SurrealQL's `TIMEOUT`. Each case asserts the
 * text sent, so a clause that is dropped or written in the wrong place fails it.
 */
import { describe, expect, test } from "bun:test";
import { Duration, RecordId, Table } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import { surql } from "../../../../sdk/src/BoundQuery.ts";
import { queryable } from "../../../../sdk/src/Query.ts";
import type { Route } from "../../../../sdk/src/Route.ts";
import type { Call } from "../../../../sdk/src/transport/Transport.ts";
import { scripted } from "../client/scripted.ts";

const routeOn = (transport: Route["transport"]): Route => ({
    transport,
    session: undefined,
    transaction: undefined,
    admit: Effect.void,
});

const sent = (call: Call | undefined) => {
    expect(call?.method).toBe("query");
    const [text, bindings] = call?.params ?? [];
    return { text, bindings };
};

const texts = async (
    program: (
        db: ReturnType<typeof queryable<never>>,
    ) => ReadonlyArray<Effect.Effect<unknown, unknown>>,
) => {
    const { transport, calls } = scripted();
    const db = queryable<never>(routeOn(transport));
    for (const call of program(db)) await Effect.runPromise(Effect.ignore(call));
    return calls.map((call) => sent(call));
};

const ada = new RecordId("person", "ada");
const bob = new RecordId("person", "bob");
const person = new Table("person");
const knows = new Table("knows");

describe("update and upsert, each way of writing a record", () => {
    test("update writes content, merge, replace and patch, each as a binding", async () => {
        const got = await texts((db) => [
            db.update(ada, { content: { name: "Ada" } }),
            db.update(ada, { merge: { age: 37 } }),
            db.update(ada, { replace: { name: "Ada" } }),
            db.update(ada, { patch: [{ op: "replace", path: "/age", value: 38 }] }),
        ]);
        expect(got.map((call) => call.text)).toEqual([
            "UPDATE ONLY $bind__0 CONTENT $bind__1",
            "UPDATE ONLY $bind__0 MERGE $bind__1",
            "UPDATE ONLY $bind__0 REPLACE $bind__1",
            "UPDATE ONLY $bind__0 PATCH $bind__1",
        ]);
        expect(got.map((call) => call.bindings)).toEqual([
            { bind__0: ada, bind__1: { name: "Ada" } },
            { bind__0: ada, bind__1: { age: 37 } },
            { bind__0: ada, bind__1: { name: "Ada" } },
            { bind__0: ada, bind__1: [{ op: "replace", path: "/age", value: 38 }] },
        ]);
    });

    test("upsert writes content, merge, replace and patch, each as a binding", async () => {
        const got = await texts((db) => [
            db.upsert(ada, { content: { name: "Ada" } }),
            db.upsert(ada, { merge: { age: 37 } }),
            db.upsert(ada, { replace: { name: "Ada" } }),
            db.upsert(ada, { patch: [{ op: "add", path: "/age", value: 38 }] }),
        ]);
        expect(got.map((call) => call.text)).toEqual([
            "UPSERT ONLY $bind__0 CONTENT $bind__1",
            "UPSERT ONLY $bind__0 MERGE $bind__1",
            "UPSERT ONLY $bind__0 REPLACE $bind__1",
            "UPSERT ONLY $bind__0 PATCH $bind__1",
        ]);
        expect(got[0]?.bindings).toEqual({ bind__0: ada, bind__1: { name: "Ada" } });
        expect(got[1]?.bindings).toEqual({ bind__0: ada, bind__1: { age: 37 } });
        expect(got[2]?.bindings).toEqual({ bind__0: ada, bind__1: { name: "Ada" } });
        expect(got[3]?.bindings).toEqual({
            bind__0: ada,
            bind__1: [{ op: "add", path: "/age", value: 38 }],
        });
    });

    test("update and upsert write their condition, output and server timeout", async () => {
        const got = await texts((db) => [
            db.update(person, {
                content: { done: true },
                where: surql`age > ${18}`,
                output: "after",
                serverTimeout: new Duration("2s"),
            }),
            db.upsert(person, {
                merge: { done: true },
                where: surql`name = ${"Ada"}`,
                output: "before",
                serverTimeout: new Duration("3s"),
            }),
        ]);
        expect(got.map((call) => call.text)).toEqual([
            "UPDATE $bind__0 CONTENT $bind__1 WHERE age > $bind__2 RETURN AFTER TIMEOUT 2s",
            "UPSERT $bind__0 MERGE $bind__1 WHERE name = $bind__2 RETURN BEFORE TIMEOUT 3s",
        ]);
        expect(got[0]?.bindings).toEqual({ bind__0: person, bind__1: { done: true }, bind__2: 18 });
        expect(got[1]?.bindings).toEqual({
            bind__0: person,
            bind__1: { done: true },
            bind__2: "Ada",
        });
    });
});

describe("a server timeout on every statement that takes one", () => {
    test("insert, delete and relate write TIMEOUT after their output", async () => {
        const got = await texts((db) => [
            db.insert(person, { content: [{ name: "Ada" }], serverTimeout: new Duration("4s") }),
            db.delete(ada, { output: "diff", serverTimeout: new Duration("5s") }),
            db.relate(ada, knows, bob, { output: "after", serverTimeout: new Duration("6s") }),
        ]);
        expect(got.map((call) => call.text)).toEqual([
            "INSERT INTO $bind__0 $bind__1 TIMEOUT 4s",
            "DELETE ONLY $bind__0 RETURN DIFF TIMEOUT 5s",
            "RELATE ONLY $bind__0->$bind__1->$bind__2 RETURN AFTER TIMEOUT 6s",
        ]);
    });

    test("each output of the fixed table is written as SurrealQL's keyword", async () => {
        const outputs = ["none", "null", "diff", "before", "after"] as const;
        const got = await texts((db) => outputs.map((output) => db.create(person, { output })));
        expect(got.map((call) => call.text)).toEqual([
            "CREATE $bind__0 RETURN NONE",
            "CREATE $bind__0 RETURN NULL",
            "CREATE $bind__0 RETURN DIFF",
            "CREATE $bind__0 RETURN BEFORE",
            "CREATE $bind__0 RETURN AFTER",
        ]);
    });
});

/**
 * The SurrealQL `create` and `insert` send for a `version` (2.2.2's `CreatePromise#version` and
 * `InsertPromise#version`): the clause, with the `DateTime` as a binding. The types that refuse
 * anything else are `typecheck/tests/version.ts`.
 */
import { describe, expect, test } from "bun:test";
import { DateTime, RecordId, Table } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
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

const ada = new RecordId("person", "ada");
const person = new Table("person");
const when = new DateTime("2024-01-01T00:00:00Z");

describe("version", () => {
    test("create sends VERSION with the DateTime bound", async () => {
        const { transport, calls } = scripted();
        const db = queryable<never>(routeOn(transport));
        await Effect.runPromise(Effect.ignore(db.create(ada, { content: {}, version: when })));
        const { text, bindings } = sent(calls[0]);
        expect(text).toBe("CREATE ONLY $bind__0 CONTENT $bind__1 VERSION $bind__2");
        expect(bindings).toEqual({ bind__0: ada, bind__1: {}, bind__2: when });
    });

    test("insert sends VERSION with the DateTime bound", async () => {
        const { transport, calls } = scripted();
        const db = queryable<never>(routeOn(transport));
        await Effect.runPromise(Effect.ignore(db.insert(person, { content: [{}], version: when })));
        const { text, bindings } = sent(calls[0]);
        expect(text).toBe("INSERT INTO $bind__0 $bind__1 VERSION $bind__2");
        expect(bindings).toEqual({ bind__0: person, bind__1: [{}], bind__2: when });
    });

    test("without a version neither sends the clause", async () => {
        const { transport, calls } = scripted();
        const db = queryable<never>(routeOn(transport));
        await Effect.runPromise(Effect.ignore(db.create(ada, { content: {} })));
        await Effect.runPromise(Effect.ignore(db.insert(person, { content: [{}] })));
        for (const call of calls) expect(String(sent(call).text)).not.toContain("VERSION");
    });
});

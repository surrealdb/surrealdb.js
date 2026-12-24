/**
 * A record's id given as text, `StringRecordId`, is a target of the record operations as a
 * `RecordId` is, as 2.2.2 took it (`internal/internal-expressions.ts`): the row of
 * `AnyRecordId` in `v3/PARITY.md` leans on it. It is sent as a binding, and reads one record.
 */
import { describe, expect, test } from "bun:test";
import { RecordId, StringRecordId, Table } from "@surrealdb/sqon";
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
    const [text, bindings] = call?.params ?? [];
    return { method: call?.method, text, bindings };
};

describe("AnyRecordId: a record's id as text", () => {
    test("is a target of select, create, update, upsert and delete, with ONLY, as a RecordId is", async () => {
        const { transport, calls } = scripted();
        const db = queryable<never>(routeOn(transport));
        const text = new StringRecordId("person:ada");
        const id = new RecordId("person", "ada");
        for (const call of [
            db.select(text),
            db.create(text),
            db.update(text),
            db.upsert(text),
            db.delete(text),
            db.select(id),
            db.select(new Table("person")),
        ]) {
            await Effect.runPromise(Effect.ignore(call));
        }
        expect(calls.map((call) => sent(call))).toEqual([
            { method: "query", text: "SELECT * FROM ONLY $bind__0", bindings: { bind__0: text } },
            { method: "query", text: "CREATE ONLY $bind__0", bindings: { bind__0: text } },
            { method: "query", text: "UPDATE ONLY $bind__0", bindings: { bind__0: text } },
            { method: "query", text: "UPSERT ONLY $bind__0", bindings: { bind__0: text } },
            {
                method: "query",
                text: "DELETE ONLY $bind__0 RETURN BEFORE",
                bindings: { bind__0: text },
            },
            { method: "query", text: "SELECT * FROM ONLY $bind__0", bindings: { bind__0: id } },
            {
                method: "query",
                text: "SELECT * FROM $bind__0",
                bindings: { bind__0: new Table("person") },
            },
        ]);
    });
});

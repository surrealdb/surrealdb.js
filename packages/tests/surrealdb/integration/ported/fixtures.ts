/**
 * What the ported 2.x integration tests share: the tables and the two records of 2.x's
 * `__helpers__/database.ts`.
 */

import { type CallFailure, RecordId, Surreal, Table } from "@surrealdb/effect";
import * as Effect from "effect/Effect";

export const personTable: Table = new Table("person");
export const graphTable: Table = new Table("graph");

export interface Person {
    readonly id: RecordId;
    readonly firstname: string;
    readonly lastname: string;
}

export const john: Person = { id: new RecordId("person", 1), firstname: "John", lastname: "Doe" };
export const mary: Person = { id: new RecordId("person", 2), firstname: "Mary", lastname: "Doe" };

/** 2.x's `insertMockRecords`: John and Mary, inserted into `person`. */
export const insertMockRecords: Effect.Effect<void, CallFailure, Surreal> = Effect.gen(
    function* () {
        const db = yield* Surreal;
        yield* db.insert(personTable, { content: [john, mary] });
    },
);

/**
 * The records of an answer in the order of their ids. SurrealDB 4.0 does not promise the order
 * of records without `ORDER BY`, and `select` and `delete` of a table take none: a test of their
 * records compares them in this order.
 */
export const byId = (answer: unknown): ReadonlyArray<unknown> => {
    if (!Array.isArray(answer)) return [answer];
    const idOf = (record: unknown): string =>
        typeof record === "object" && record !== null && "id" in record ? String(record.id) : "";
    return [...answer].sort((a, b) => idOf(a).localeCompare(idOf(b)));
};

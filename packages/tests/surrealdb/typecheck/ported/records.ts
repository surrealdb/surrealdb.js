/**
 * Type tests of the 2.x record-operation integration tests that 3.0 replaces with a type.
 * Nothing here runs. Each mark is a 2.x test whose call 3.0 does not take, but `relateMany`.
 */
import { DateTime, RecordId, type Surreal, Table } from "@surrealdb/effect";

declare const db: Surreal["Service"];
const person = new Table("person");
const one = new RecordId("person", 1);

/** 2.2.2's list form of `relate` is kept (ruling 11): an edge from each record to each. */
export const relateMany = db.relate([one], person, [one]);

// @ts-expect-error a list makes many edges, so the edge is a table: one edge id cannot name them
export const relateManyToOneEdge = db.relate([one], new RecordId("knows", 1), [one]);

// @ts-expect-error SurrealDB has no VERSION clause for DELETE, and `delete` takes no version
export const deleteAtVersion = db.delete(person, { version: new DateTime(0) });

// @ts-expect-error SurrealDB has no VERSION clause for RELATE, and `relate` takes no version
export const relateAtVersion = db.relate(one, person, one, { version: new DateTime(0) });

// @ts-expect-error the session's variables are not shown to the caller (decision 35)
export const parameters: unknown = db.parameters;

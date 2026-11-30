/**
 * Type tests of the 2.x record-operation integration tests that 3.0 replaces with a type.
 * Nothing here runs. Each mark is a 2.x test whose call 3.0 does not take.
 */
import { DateTime, RecordId, type Surreal, Table } from "surrealdb";

declare const db: Surreal["Service"];
const person = new Table("person");
const one = new RecordId("person", 1);

// @ts-expect-error `relate` relates one record to one record: arrays are written in `query`
export const relateMany = db.relate([one], person, [one]);

// @ts-expect-error SurrealDB has no VERSION clause for DELETE, and `delete` takes no version
export const deleteAtVersion = db.delete(person, { version: new DateTime(0) });

// @ts-expect-error SurrealDB has no VERSION clause for RELATE, and `relate` takes no version
export const relateAtVersion = db.relate(one, person, one, { version: new DateTime(0) });

// @ts-expect-error the session's variables are not shown to the caller (decision 35)
export const parameters: unknown = db.parameters;

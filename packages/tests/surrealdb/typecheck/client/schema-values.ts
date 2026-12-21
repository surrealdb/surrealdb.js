/**
 * Type tests of the value schemas of `surrealdb/schema`. Nothing here runs.
 *
 * A schema of a record id or a table names its table in the type it decodes into, so a link to the
 * wrong table does not compile where the decoded value is used. Each value schema decodes into the
 * core's own class.
 *
 * The entry is not wired into the package's exports yet, so this file imports it by its path.
 */

import type { DateTime, Decimal, RecordId, Table, U8 } from "@surrealdb/effect";
import type { Types } from "effect";
import * as SurrealSchema from "../../../../sdk/src/schema/index.ts";

const Person = SurrealSchema.RecordIdOf("person");
const person: Types.Equals<typeof Person.Type, RecordId<"person">> = true;
const PersonTable = SurrealSchema.TableOf("person");
const table: Types.Equals<typeof PersonTable.Type, Table<"person">> = true;
const dateTime: Types.Equals<typeof SurrealSchema.DateTimeFromString.Type, DateTime> = true;
const fromText: Types.Equals<typeof SurrealSchema.DecimalFromString.Encoded, string> = true;
const decimal: Types.Equals<typeof SurrealSchema.DecimalSchema.Type, Decimal> = true;
const u8: Types.Equals<typeof SurrealSchema.U8FromNumber.Type, U8> = true;

declare const decodedPerson: typeof Person.Type;
declare const decodedDecimal: typeof SurrealSchema.DecimalFromString.Type;
// @ts-expect-error a record id of `person` is not a record id of `company`
const company: RecordId<"company"> = decodedPerson;
// @ts-expect-error a decimal read from text is not a datetime
const notADate: DateTime = decodedDecimal;

export const proofs = [person, table, dateTime, fromText, decimal, u8, company, notADate];

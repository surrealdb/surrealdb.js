/**
 * Type tests of the value rows of `v3/PARITY.md` this file covers: each is re-exported from
 * `@surrealdb/sqon` by `surrealdb`, with its schemas in `surrealdb/schema`. Imported by the
 * names a consumer uses, so a lost re-export fails this file. Nothing runs.
 */

import {
    DateTime,
    Decimal,
    Duration,
    type InvalidDecimalError,
    type InvalidDurationError,
    RecordId,
    type RecordIdValue,
} from "@surrealdb/effect";
import type {
    DateTimeFromString,
    DateTimeSchema,
    DecimalFromString,
    DecimalSchema,
    DurationFromString,
    DurationSchema,
} from "@surrealdb/effect/schema";
import type { Types } from "effect";

export const dateTime: {
    readonly value: DateTime;
    readonly schema: Types.Equals<typeof DateTimeSchema.Type, DateTime>;
    readonly fromString: Types.Equals<typeof DateTimeFromString.Type, DateTime>;
    readonly text: Types.Equals<typeof DateTimeFromString.Encoded, string>;
} = { value: new DateTime(new Date(-1500)), schema: true, fromString: true, text: true };

export const decimal: {
    readonly value: Decimal;
    readonly error: InvalidDecimalError | undefined;
    readonly schema: Types.Equals<typeof DecimalSchema.Type, Decimal>;
    readonly fromString: Types.Equals<typeof DecimalFromString.Type, Decimal>;
} = { value: new Decimal("0.5e1"), error: undefined, schema: true, fromString: true };

export const duration: {
    readonly value: Duration;
    readonly error: InvalidDurationError | undefined;
    readonly schema: Types.Equals<typeof DurationSchema.Type, Duration>;
    readonly fromString: Types.Equals<typeof DurationFromString.Type, Duration>;
} = { value: new Duration("1s"), error: undefined, schema: true, fromString: true };

/** A type only: the keys a record id may have. */
export const recordIdValue: ReadonlyArray<RecordIdValue> = [
    "a",
    1,
    1n,
    ["a", 1],
    { a: 1 },
    new RecordId("person", "ada").id,
];
// @ts-expect-error a key is a string, a number, a bigint, a uuid, an array or an object
export const booleanKey: RecordIdValue = true;

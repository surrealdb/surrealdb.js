/**
 * Effect Schemas for the values SurrealDB answers with, for decoding records with
 * `SurrealClient.request(f, { schema })`.
 *
 * Each recognises the value classes of `surrealdb`, including those of another copy of the
 * package, as the classes' own `instanceof` does.
 *
 * ```ts
 * import * as SurrealSchema from "@surrealdb/effect/schema";
 *
 * const Person = Schema.Struct({
 *     id: SurrealSchema.RecordIdOf("person"),
 *     born: SurrealSchema.DateTime,
 *     balance: SurrealSchema.Decimal,
 * });
 * ```
 *
 * @module
 */
import * as Schema from "effect/Schema";
import * as Sdk from "surrealdb";

/** A Schema for instances of a 2.x value class, typed explicitly so its declaration can be named */
const instance = <A>(
    of: abstract new (...args: never[]) => A,
    identifier: string,
    description: string,
): Schema.declare<A> => Schema.declare((u): u is A => u instanceof of, { identifier, description });

/** A record id of any table */
export const RecordId: Schema.declare<Sdk.RecordId> = instance(
    Sdk.RecordId,
    "RecordId",
    "a SurrealDB record id",
);

/** A record id of one table, such as `RecordIdOf("person")` */
export const RecordIdOf = <const Tb extends string>(table: Tb): Schema.declare<Sdk.RecordId<Tb>> =>
    Schema.declare(
        (u): u is Sdk.RecordId<Tb> => u instanceof Sdk.RecordId && u.table.name === table,
        {
            identifier: `RecordId<${table}>`,
            description: `a SurrealDB record id of the ${table} table`,
        },
    );

/** A table name */
export const Table: Schema.declare<Sdk.Table> = instance(Sdk.Table, "Table", "a SurrealDB table");

/** A SurrealDB `datetime`, with nanosecond precision */
export const DateTime: Schema.declare<Sdk.DateTime> = instance(
    Sdk.DateTime,
    "DateTime",
    "a SurrealDB datetime",
);

/** A SurrealDB `duration` */
export const Duration: Schema.declare<Sdk.Duration> = instance(
    Sdk.Duration,
    "Duration",
    "a SurrealDB duration",
);

/** A SurrealDB `uuid` */
export const Uuid: Schema.declare<Sdk.Uuid> = instance(Sdk.Uuid, "Uuid", "a SurrealDB uuid");

/** A SurrealDB `decimal`, without loss of precision */
export const Decimal: Schema.declare<Sdk.Decimal> = instance(
    Sdk.Decimal,
    "Decimal",
    "a SurrealDB decimal",
);

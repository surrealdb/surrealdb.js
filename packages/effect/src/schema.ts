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

/** A record id of any table */
export const RecordId: Schema.declare<Sdk.RecordId> = Schema.declare(
    (u): u is Sdk.RecordId => u instanceof Sdk.RecordId,
    { identifier: "RecordId", description: "a SurrealDB record id" },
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
export const Table: Schema.declare<Sdk.Table> = Schema.declare(
    (u): u is Sdk.Table => u instanceof Sdk.Table,
    { identifier: "Table", description: "a SurrealDB table" },
);

/** A SurrealDB `datetime`, with nanosecond precision */
export const DateTime: Schema.declare<Sdk.DateTime> = Schema.declare(
    (u): u is Sdk.DateTime => u instanceof Sdk.DateTime,
    { identifier: "DateTime", description: "a SurrealDB datetime" },
);

/** A SurrealDB `duration` */
export const Duration: Schema.declare<Sdk.Duration> = Schema.declare(
    (u): u is Sdk.Duration => u instanceof Sdk.Duration,
    { identifier: "Duration", description: "a SurrealDB duration" },
);

/** A SurrealDB `uuid` */
export const Uuid: Schema.declare<Sdk.Uuid> = Schema.declare(
    (u): u is Sdk.Uuid => u instanceof Sdk.Uuid,
    { identifier: "Uuid", description: "a SurrealDB uuid" },
);

/** A SurrealDB `decimal`, without loss of precision */
export const Decimal: Schema.declare<Sdk.Decimal> = Schema.declare(
    (u): u is Sdk.Decimal => u instanceof Sdk.Decimal,
    { identifier: "Decimal", description: "a SurrealDB decimal" },
);

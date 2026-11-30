/**
 * Effect support for the SurrealDB JavaScript SDK.
 *
 * `SurrealClient` holds the service, its layers and its operations; `SurrealError` the one failure
 * type, whose `reason` says what went wrong.
 *
 * ```ts
 * import { Effect, Schema } from "effect";
 * import { SurrealClient } from "@surrealdb/effect";
 * import { Table } from "surrealdb";
 *
 * const program = SurrealClient.request((db) => db.select(new Table("person")), {
 *     schema: Schema.Array(Person),
 * });
 * ```
 *
 * @module
 */
export * as SurrealClient from "./SurrealClient";
export * as SurrealError from "./SurrealError";

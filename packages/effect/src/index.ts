/**
 * Effect support for the SurrealDB JavaScript SDK: the `SurrealClient` service and its operations,
 * and the one failure type, `SurrealError`.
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

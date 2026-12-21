/**
 * `version` on `create` and `insert` (2.2.2's `CreatePromise#version` and
 * `InsertPromise#version`), against the real declarations. Nothing here runs: the text each
 * sends is `unit/tests/version.test.ts`.
 *
 * - Both take a `DateTime`, so a version is never text the caller wrote into the statement.
 */
import type { Connection, DateTime, RecordId, Table } from "@surrealdb/effect";

declare const db: Connection;
declare const id: RecordId;
declare const table: Table;
declare const when: DateTime;

export const createVersion = db.create(id, { content: {}, version: when });
export const insertVersion = db.insert(table, { content: [{}], version: when });

// @ts-expect-error a version is a DateTime, not text
export const createVersionText = db.create(id, { content: {}, version: "2024-01-01T00:00:00Z" });

// @ts-expect-error a version is a DateTime, not a JavaScript Date
export const insertVersionDate = db.insert(table, { content: [{}], version: new Date() });

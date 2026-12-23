/**
 * Type tests of the 2.x transaction integration tests that 3.0 replaces with a type. Nothing here
 * runs.
 */
import type { Surreal } from "@surrealdb/effect";

declare const db: Surreal["Service"];

// @ts-expect-error `transaction` takes a list of queries: one query alone is not a batch
export const notAList = db.transaction("RETURN 1");

// @ts-expect-error a batch's queries are text or a `BoundQuery`, not a number
export const notAQuery = db.transaction([1]);

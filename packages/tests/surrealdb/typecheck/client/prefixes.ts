/**
 * 2.2.2's tags `s`, `d`, `r` and `u` are not part of 3.0 (D36): `d`, `r` and `u` passed their
 * interpolated values to `s` as one array, so a second value was written into the first slot
 * and every later slot was left empty. A value is made with its own constructor, `DateTime`,
 * `StringRecordId` or `Uuid`, which `surrealdb` re-exports. Nothing here runs.
 */
// @ts-expect-error the tag d is not exported: a DateTime is made with its constructor
import { d } from "surrealdb";

export const removed = d;

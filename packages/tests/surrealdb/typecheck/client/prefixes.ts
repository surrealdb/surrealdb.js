/**
 * 2.2.2's tags `s`, `d`, `r` and `u`, kept by ruling 8 of the second review with D36 fixed,
 * against the real declarations of `surrealdb`. Nothing here runs.
 *
 * - Each makes its value: text, a `DateTime`, a `StringRecordId`, a `Uuid`.
 * - A value is text, a number, a bigint or a boolean: 2.2.2's `s` dropped a `null` or an
 *   `undefined` without a word, so here one does not compile.
 */

import { type DateTime, d, r, type StringRecordId, s, type Uuid, u } from "@surrealdb/effect";
import type { Types } from "effect";

type Assert<T extends true> = T;
declare const year: number;

const text = s`Hello ${"World"}! ${123}`;
const date = d`${year}-01-02T00:00:00Z`;
const record = r`person:${1}`;
const uuid = u`3c467084-4ac4-4938-b26a-13cadf3ab7e9`;

export type PrefixValues = [
    Assert<Types.Equals<typeof text, string>>,
    Assert<Types.Equals<typeof date, DateTime>>,
    Assert<Types.Equals<typeof record, StringRecordId>>,
    Assert<Types.Equals<typeof uuid, Uuid>>,
];

declare const missing: string | undefined;

// @ts-expect-error a value that may be undefined is not written: 2.2.2 dropped it without a word
export const dropped = s`Hello ${missing}`;

// @ts-expect-error null is not a value a prefix writes
export const nothing = d`${null}`;

// @ts-expect-error an object is not written as text: it would read [object Object]
export const object = r`person:${{ id: 1 }}`;

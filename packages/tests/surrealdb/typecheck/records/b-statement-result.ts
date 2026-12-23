/**
 * A `StatementResult` is read-only (row `StatementResult` of `v3/PARITY.md`): none of its five
 * fields can be written. Nothing here runs.
 */
import type { QueryStats, StatementResult } from "@surrealdb/effect";

declare const stats: QueryStats;

export const eachFieldReadOnly = (result: StatementResult) => {
    // @ts-expect-error a statement's position cannot be written
    result.index = 1;
    // @ts-expect-error a statement's value cannot be written
    result.value = [];
    // @ts-expect-error what the server reported of a statement cannot be written
    result.stats = stats;
    // @ts-expect-error a statement's kind cannot be written
    result.type = "live";
    // @ts-expect-error whether a statement gave one value cannot be written
    result.single = true;
};

/** The control: each field is read. */
export const read = (result: StatementResult) =>
    [result.index, result.value, result.stats, result.type, result.single] as const;

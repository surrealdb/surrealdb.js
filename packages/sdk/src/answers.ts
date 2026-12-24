/**
 * The one reader of the answer of a `query` call: one result or one server failure per
 * statement. `query`, `execute`, the record operations, the batch of `transaction` and the
 * registration of a live query all read their answers here, so a statement's failure is told
 * apart the same way everywhere.
 *
 * The server answers a `query` call with one entry for each statement it ran: `{ status: "OK",
 * result }` or `{ status: "ERR", result, kind?, details? }`. Anything else is not an answer a
 * `query` can have, and fails with `SurrealProtocolError` of reason `unexpected-answer`. A failed
 * statement is read by `readServerError`, which decides by the server's kind and code, never by
 * the text of its message. The one exception is `isLegacyConsequence`, for an error that carries
 * no kind and no details (decision 25).
 *
 * Internal: not exported from the entry.
 */
import { Duration } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import { type ServerFailure, SurrealProtocolError, SurrealQueryError } from "./errors.ts";
import { readServerError } from "./internal/server-error.ts";
import { readTrace } from "./Trace.ts";
import type { StatementReport, StreamChunk } from "./transport/Transport.ts";

/**
 * What the server reported of one statement, as 2.2.2's `QueryStats` (ruling 5 of the second
 * review). SurrealDB reports only how long the statement took, over every transport and in the
 * embedded engines: the counts are `-1`, which means the server did not report them, not that
 * nothing was received or scanned.
 */
export interface QueryStats {
    /** The number of records returned, or `-1` when it was not reported. */
    readonly recordsReceived: number;
    /** The number of bytes returned, or `-1` when it was not reported. */
    readonly bytesReceived: number;
    /** The number of records scanned, or `-1` when it was not reported. */
    readonly recordsScanned: number;
    /** The number of bytes scanned, or `-1` when it was not reported. */
    readonly bytesScanned: number;
    /** How long the statement took to execute, as the server reported it. */
    readonly duration: Duration;
}

/**
 * What one statement of a query gave: its result, or the server's failure, and what the server
 * reported of it. `stats` is absent when the entry carried no time the client can read.
 */
export type StatementAnswer =
    | { readonly ok: true; readonly value: unknown; readonly stats?: QueryStats }
    | { readonly ok: false; readonly error: ServerFailure; readonly stats?: QueryStats };

/**
 * The stats of an entry whose only measurement is its `time`, in the wire's text, as 2.2.2's
 * `statsFromTime` (`internal/query-stats.ts`). A time that is not text, or that cannot be read
 * as a duration, gives none: the answer is still the statement's.
 */
export const statsOf = (entry: object): { readonly stats?: QueryStats } => {
    const time = "time" in entry ? entry.time : undefined;
    if (typeof time !== "string") return {};
    let duration: Duration;
    try {
        duration = Duration.parseFloat(time);
    } catch {
        return {};
    }
    return {
        stats: Object.freeze({
            recordsReceived: -1,
            bytesReceived: -1,
            recordsScanned: -1,
            bytesScanned: -1,
            duration,
        }),
    };
};

const isEntry = (
    value: unknown,
): value is { readonly status: unknown; readonly result?: unknown } =>
    typeof value === "object" && value !== null && "status" in value;

/** Skip the retry observer's second decode on success. The operation still reads every entry. */
export const allSucceeded = (raw: unknown): boolean =>
    Array.isArray(raw) && raw.every((entry: unknown) => isEntry(entry) && entry.status === "OK");

const unexpected = (cause: unknown): SurrealProtocolError =>
    new SurrealProtocolError({ reason: "unexpected-answer", cause });

/** The one pattern 2.2.2 read, in `internal/root-cause.ts`, from a server that sends no kind. */
const LEGACY_CONSEQUENCE = /^The query was not executed due to a (failed|cancelled) transaction/;

/** The failures read from an entry with no kind and no details whose message is a consequence. */
const legacyConsequences = new WeakSet<ServerFailure>();

/**
 * True for the failure of an entry that carries no kind and no details, as a 2.x server sends
 * every failure, whose message is the one 2.2.2 took for a consequence. The only place the client
 * reads a message (decision 25): an entry with a kind or details is never read by its message.
 */
const isLegacyConsequence = (entry: object, error: ServerFailure): boolean =>
    !("kind" in entry && typeof entry.kind === "string" && entry.kind.length > 0) &&
    !("details" in entry && entry.details !== undefined && entry.details !== null) &&
    LEGACY_CONSEQUENCE.test(error.message);

/** Reads the answer of a `query` call. Each failed statement keeps its index. */
export const readAnswers = (
    raw: unknown,
): Effect.Effect<ReadonlyArray<StatementAnswer>, SurrealProtocolError> => {
    if (!Array.isArray(raw)) return Effect.fail(unexpected(raw));
    const answers: Array<StatementAnswer> = [];
    for (const [statement, entry] of raw.entries()) {
        if (!isEntry(entry)) return Effect.fail(unexpected(raw));
        if (entry.status === "OK") {
            answers.push(Object.freeze({ ok: true, value: entry.result, ...statsOf(entry) }));
        } else if (entry.status === "ERR") {
            const error = readServerError(entry, { statement });
            if (isLegacyConsequence(entry, error)) legacyConsequences.add(error);
            answers.push(Object.freeze({ ok: false, error, ...statsOf(entry) }));
        } else return Effect.fail(unexpected(raw));
    }
    return Effect.succeed(Object.freeze(answers));
};

/** The time and the kind of statement a buffered entry reports, as a stream's end carries them. */
const reportOf = (entry: unknown): StatementReport => {
    if (typeof entry !== "object" || entry === null) return {};
    const time = "time" in entry && typeof entry.time === "string" ? entry.time : undefined;
    const type = "type" in entry && typeof entry.type === "string" ? entry.type : undefined;
    // A statement's trace, when the call asked for one, as 2.2.2's buffered stream carried it.
    const trace = "trace" in entry ? readTrace(entry.trace) : undefined;
    return {
        ...(time === undefined ? {} : { time }),
        ...(type === undefined ? {} : { type }),
        ...(trace === undefined ? {} : { trace }),
    };
};

/**
 * A buffered answer of a `query` call as the chunks of a stream, as 2.2.2's buffered protocol
 * gave a stream its chunks (`RpcEngine#toChunks`): a statement whose value is a list is one batch
 * of its rows and its end, any other is its single value, and a failed one is its failure. What a
 * stream asked of a server that refused to stream is answered with.
 */
export const chunksOfAnswer = (
    raw: unknown,
): Effect.Effect<ReadonlyArray<StreamChunk>, SurrealProtocolError> =>
    Effect.map(readAnswers(raw), (answers) => {
        const entries: ReadonlyArray<unknown> = Array.isArray(raw) ? raw : [];
        return Object.freeze(
            answers.flatMap((answer, statement): ReadonlyArray<StreamChunk> => {
                if (!answer.ok)
                    return [{ kind: "failed", statement, batch: 0, error: answer.error }];
                const report = reportOf(entries[statement]);
                const value = answer.value;
                if (!Array.isArray(value)) {
                    return [{ kind: "single", statement, batch: 0, value, ...report }];
                }
                if (value.length === 0)
                    return [{ kind: "finished", statement, batch: 0, ...report }];
                return [
                    { kind: "rows", statement, batch: 0, rows: value },
                    { kind: "finished", statement, batch: 1, ...report },
                ];
            }),
        );
    });

/**
 * True for the failure of a statement that did not run because another statement of its
 * transaction failed: the server reports every other statement of a failed transaction as not
 * executed or cancelled. Such a failure is a consequence, never the cause. Decided by the kind of
 * the server's detail, or, for an entry with no kind and no details, by `isLegacyConsequence`.
 */
const isConsequence = (error: ServerFailure): boolean =>
    legacyConsequences.has(error) ||
    (error instanceof SurrealQueryError &&
        (error.details?.kind === "NotExecuted" || error.details?.kind === "Cancelled"));

/**
 * The failure that made a query fail, or `undefined` when no statement failed. In a transaction
 * the cause is not always the first failure: a conflict, for one, is reported on the `COMMIT`,
 * after a failure for every statement before it. So the first failure that is not a consequence
 * of another is the cause, and the first failure when all are.
 */
export const causeOf = (answers: ReadonlyArray<StatementAnswer>): ServerFailure | undefined => {
    let first: ServerFailure | undefined;
    for (const answer of answers) {
        if (answer.ok) continue;
        if (!isConsequence(answer.error)) return answer.error;
        first ??= answer.error;
    }
    return first;
};

/**
 * The result of every statement of a query's answer, in order, or the failure that made the
 * query fail (`causeOf`), which names its statement. Statements before a failed one may have
 * been applied, unless the query was one transaction.
 */
export const resultsOf = (
    raw: unknown,
): Effect.Effect<ReadonlyArray<unknown>, ServerFailure | SurrealProtocolError> =>
    Effect.flatMap(readAnswers(raw), (answers) => {
        const cause = causeOf(answers);
        return cause === undefined
            ? Effect.succeed(
                  Object.freeze(answers.map((answer) => (answer.ok ? answer.value : undefined))),
              )
            : Effect.fail(cause);
    });

/** The result of the only statement of a query the SDK built, or its failure. */
export const single = (
    answers: ReadonlyArray<StatementAnswer>,
): Effect.Effect<unknown, ServerFailure | SurrealProtocolError> => {
    const [answer, ...rest] = answers;
    if (answer === undefined || rest.length > 0) return Effect.fail(unexpected(answers));
    return answer.ok ? Effect.succeed(answer.value) : Effect.fail(answer.error);
};

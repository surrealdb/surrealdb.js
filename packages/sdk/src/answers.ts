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
import * as Effect from "effect/Effect";
import { type ServerFailure, SurrealProtocolError, SurrealQueryError } from "./errors.ts";
import { readServerError } from "./internal/server-error.ts";

/** What one statement of a query gave: its result, or the server's failure. */
export type StatementAnswer =
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly error: ServerFailure };

const isEntry = (
    value: unknown,
): value is { readonly status: unknown; readonly result?: unknown } =>
    typeof value === "object" && value !== null && "status" in value;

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
        if (entry.status === "OK") answers.push(Object.freeze({ ok: true, value: entry.result }));
        else if (entry.status === "ERR") {
            const error = readServerError(entry, { statement });
            if (isLegacyConsequence(entry, error)) legacyConsequences.add(error);
            answers.push(Object.freeze({ ok: false, error }));
        } else return Effect.fail(unexpected(raw));
    }
    return Effect.succeed(Object.freeze(answers));
};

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

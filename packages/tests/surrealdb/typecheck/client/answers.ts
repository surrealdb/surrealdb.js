/**
 * The answers of every statement and a stream of several statements (2.2.2 `Query#responses` and
 * `Query#stream`), against the real declarations of `surrealdb`. Nothing here runs.
 *
 * - A statement's answer is its result or the server's failure, and the failure is one of the
 *   server's ten kinds: narrowing on `ok` gives one or the other, never both.
 * - Neither call takes a decoder, so a decoder in its options does not compile, nor a key it does
 *   not have, nor options that could hold anything.
 * - The stream needs `Capability.Streaming`, so over HTTP it does not compile.
 */

import {
    type CallFailure,
    type Capability,
    type Connection,
    type Duration,
    type QueryChunk,
    type QueryStats,
    type ServerFailure,
    type SqlType,
    type StatementAnswer,
    type StatementResult,
    Surreal,
    type SurrealUnsupportedFeatureError,
    type Transport,
} from "@surrealdb/effect";
import { Effect, Schema, Stream, type Types } from "effect";

declare const db: Connection;
declare const anything: Record<string, unknown>;
type Assert<T extends true> = T;

const answers = db.queryAnswers("RETURN 1; THROW 'no'");
const chunks = db.queryStream("SELECT * FROM a; SELECT * FROM b", { bindings: { n: 1 } });
const statements = db.queryStatements("SELECT * FROM a; RETURN 1");

export type AnswerChannels = [
    Assert<Types.Equals<Effect.Success<typeof answers>, ReadonlyArray<StatementAnswer>>>,
    Assert<Types.Equals<Effect.Error<typeof answers>, CallFailure>>,
    Assert<Types.Equals<Effect.Services<typeof answers>, never>>,
    Assert<Types.Equals<Stream.Success<typeof chunks>, QueryChunk>>,
    Assert<Types.Equals<Stream.Error<typeof chunks>, CallFailure | SurrealUnsupportedFeatureError>>,
    Assert<Types.Equals<Stream.Services<typeof chunks>, Capability.Streaming>>,
    Assert<Types.Equals<Stream.Success<typeof statements>, StatementResult>>,
    Assert<
        Types.Equals<Stream.Error<typeof statements>, CallFailure | SurrealUnsupportedFeatureError>
    >,
    Assert<Types.Equals<Stream.Services<typeof statements>, Capability.Streaming>>,
    Assert<Types.Equals<StatementResult["type"], "live" | "kill" | "other">>,
    Assert<Types.Equals<StatementResult["stats"], QueryStats | undefined>>,
    // A chunk of a query is the transport's chunk, so a declaration can name it as either.
    Assert<Types.Equals<QueryChunk, Transport.StreamChunk>>,
    // A 4.0.0 server names an untyped column's type `null`, which the reader keeps.
    Assert<Types.Equals<SqlType["name"], string | null>>,
];

/**
 * Every answer, kept or failed, may carry what the server reported of its statement (ruling 5):
 * 2.2.2's `QueryStats`, whose duration is the SurrealQL `Duration` of the values, and whose
 * fields cannot be written.
 */
export type StatsChannels = [
    Assert<Types.Equals<StatementAnswer["stats"], QueryStats | undefined>>,
    Assert<Types.Equals<QueryStats["duration"], Duration>>,
    Assert<
        Types.Equals<
            keyof QueryStats,
            "recordsReceived" | "bytesReceived" | "recordsScanned" | "bytesScanned" | "duration"
        >
    >,
];

export const statsReadOnly = (stats: QueryStats) => {
    // @ts-expect-error what the server reported cannot be written
    stats.recordsReceived = 1;
};

/** A failed answer holds the server's error and no value; a kept one holds a value. */
export const read = (answer: StatementAnswer): unknown => {
    if (answer.ok) return answer.value;
    const failure: ServerFailure = answer.error;
    // @ts-expect-error a failed statement's answer has no value
    return [failure, answer.value];
};

/** A failed chunk holds the server's error and names its statement. */
export const failedOf = (chunk: QueryChunk): ServerFailure | number =>
    chunk.kind === "failed" ? chunk.error : chunk.statement;

// @ts-expect-error queryAnswers takes no decoder: its answers are each statement's own
export const answersDecoded = db.queryAnswers("RETURN 1", { decoder: Schema.Number });

// @ts-expect-error queryStream takes no decoder: a chunk is not a row
export const streamDecoded = db.queryStream("RETURN 1", { decoder: Schema.Number });

// @ts-expect-error a key the options do not have is refused
export const answersExtra = db.queryAnswers("RETURN 1", { bufferRows: 1 });

// @ts-expect-error options that could hold anything, a decoder among it, are refused
export const answersAnything = db.queryAnswers("RETURN 1", anything);

declare const httpUrl: `http://${string}`;
const overHttp = Effect.provide(
    Effect.gen(function* () {
        const client = yield* Surreal;
        return yield* Stream.runCollect(client.queryStream("RETURN 1"));
    }),
    Surreal.layerHttp(httpUrl),
);
const statementsOverHttp = Effect.provide(
    Effect.gen(function* () {
        const client = yield* Surreal;
        return yield* Stream.runCollect(client.queryStatements("RETURN 1"));
    }),
    Surreal.layerHttp(httpUrl),
);
// @ts-expect-error the statements of a stream need Capability.Streaming, which HTTP does not provide
export const statementsHttp: Effect.Effect<unknown, unknown, never> = statementsOverHttp;

// @ts-expect-error queryStatements takes no decoder: a statement's value is the server's
export const statementsDecoded = db.queryStatements("RETURN 1", { decoder: Schema.Number });

// @ts-expect-error a stream of statements needs Capability.Streaming, which HTTP does not provide
export const streamOverHttp: Effect.Effect<unknown, unknown, never> = overHttp;

// @ts-expect-error a kind of trace the server does not have is refused
export const badKind = db.queryTraced("RETURN 1", { kinds: ["everything"] });

// A stream asks for a trace by `trace`, of the kinds a server has, as 2.2.2's `trace(kinds)`.
export const streamTraced = db.queryStream("RETURN 1", { trace: ["relations"] });
// @ts-expect-error a stream's trace takes only a kind of trace the server has
export const streamBadKind = db.queryStream("RETURN 1", { trace: ["everything"] });
// The statements of a stream ask for one the same way.
export const statementsTraced = db.queryStatements("RETURN 1", { trace: [] });
// @ts-expect-error a query that is not SurrealQL asks for no trace, as 2.2.2 refused it for gql
export const gqlTraced = db.gqlAnswers("MATCH (p:person) RETURN p", { trace: [] });

// @ts-expect-error a traced query takes no decoder: a trace belongs to the statement
export const tracedDecoded = db.queryTraced("RETURN 1", { decoder: Schema.Number });

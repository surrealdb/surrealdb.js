/**
 * The calls a session and a transaction share: `query`, `queryRows`, `execute` and the record
 * operations, with their options and decoders.
 *
 * Every operation declares its exact error union and its requirements in `Queryable`. Each body is
 * given that type at a commented assertion, and checked beside it (`body.ts`): a change in the
 * implementation that adds or drops a failure, a service or an answer does not compile. Where a call has a form with a
 * decoder and one without, the form with the decoder is declared first, and the options of the
 * other say `decoder?: never` (decision 36).
 *
 * `queryable(route)` implements them for one session or transaction. Each is defined with its
 * span (`telemetry.ts`), runs the route's `admit` before anything is sent, reads its decoder from
 * the options when it runs (`hidden-decoder` in `v3/TYPES.md`) and builds its SurrealQL as 2.2.2
 * did, with every value a binding and never text.
 */
import { type RecordId, Table } from "@surrealdb/sqon";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";
import type { ApiOptions, DefaultPaths, SurrealApi } from "./Api.ts";
import { chunksOfAnswer, type QueryStats, readAnswers, type StatementAnswer } from "./answers.ts";
import { type Bindings, BoundQuery, render, surql } from "./BoundQuery.ts";
import type { Exactly } from "./body.ts";
import * as Capability from "./Capability.ts";
import {
    type AnyClauses,
    type ConditionClauses,
    type CreateClauses,
    type CreateTarget,
    deleteOf,
    type InsertClauses,
    insertOf,
    type NoWriting,
    type RecordTarget,
    relateOf,
    type SelectClauses,
    selectOf,
    type WriteClauses,
    type Writing,
    writeOf,
} from "./Clauses.ts";
import {
    type AnyDecoder,
    type Decode,
    type Decoded,
    type DecoderServices,
    load,
    type WithDecoder,
    type WithoutDecoder,
} from "./decoder.ts";
import {
    type CallFailure,
    type SurrealDecodeError,
    SurrealEncodeError,
    SurrealTimeoutError,
    type SurrealUnsupportedFeatureError,
    SurrealUsageError,
} from "./errors.ts";
import { apiOf } from "./internal/api.ts";
import { composed, type QueryInput } from "./QueryList.ts";
import { CurrentRequestTimeout } from "./RequestTimeout.ts";
import {
    admitted,
    callOf,
    type Route,
    requireFeature,
    resultsOf,
    rowsInOrder,
    sameConnection,
    send,
} from "./Route.ts";
import type { Session } from "./Session.ts";
import { type Execute, executeOn } from "./Statement.ts";
import { type StatementResult, statementsOf } from "./StatementResult.ts";
import { mergeTraces, type QueryTrace, readTrace, type TraceKind, traceKindsOf } from "./Trace.ts";
import { annotate, operation } from "./telemetry.ts";
import type { Call, StreamChunk } from "./transport/Transport.ts";

// ---------------------------------------------------------------------------------------------
// Queries, bindings and decoders. Each has one definition: queries and bindings in
// `BoundQuery.ts`, decoders in `decoder.ts`, which also reads a decoder from the options at run
// time. Without a decoder, an answer is `unknown`.
// ---------------------------------------------------------------------------------------------

export type {
    AnyDecoder,
    QueryStats,
    StatementAnswer,
    Bindings,
    BoundQuery,
    Decoded,
    DecoderServices,
    WithDecoder,
    WithoutDecoder,
};

/** The answer of a call with a decoder: its type, its error and its services. */
export type Answer<D extends AnyDecoder, E, R = never> = Effect.Effect<
    Decoded<D>,
    E | SurrealDecodeError,
    DecoderServices<D> | R
>;

// ---------------------------------------------------------------------------------------------
// Options and calls, as the target declared them
// ---------------------------------------------------------------------------------------------

/**
 * `never` for a type with a string index signature, and `unknown` for one that names its fields.
 * A value typed `Record<string, unknown>` could hold anything, a decoder or the bindings
 * themselves, and the compiler's check for a type with no field in common skips it, so a form
 * without a decoder refuses such a value as its options. It reads every member of a union.
 */
export type NoIndexSignature<O> = [
    O extends unknown ? (string extends keyof O ? true : never) : never,
] extends [never]
    ? unknown
    : never;

/**
 * `never` when `O` has a key that `Shape` does not, `unknown` otherwise. A form made generic so
 * that it can see an index signature loses the check of an object literal's extra keys, so this
 * puts it back: `{ bindings, signal }` is refused, and so is a key pattern such as `dec${string}`
 * that could hide a decoder. It reads every member of a union of options, and one bad member
 * makes the whole refused.
 */
export type OnlyKeysOf<O, Shape> = [
    O extends unknown ? Exclude<keyof O, keyof Shape> : never,
] extends [never]
    ? unknown
    : never;

// Each kind of options has its fields, which the form with a decoder adds the decoder to, and an
// exported type for the form without one, which says it holds none. So a variable declared with
// an exported options type cannot hold a decoder, and pass it where it would be dropped.

export interface QueryFields {
    readonly bindings?: Bindings;
}
export interface QueryOptions extends QueryFields, WithoutDecoder {}

/** `select`'s clauses. Without a decoder, the answer is `unknown`. */
export interface SelectFields extends SelectClauses {}

/**
 * `fields` or `value`, not both: with both, `value` would win and `fields` be dropped (N09). The
 * options that name both make `value` `never`, so they do not compile.
 */
export type OneSelection<O> = O extends { readonly fields: unknown }
    ? O extends { readonly value: unknown }
        ? { readonly value: never }
        : unknown
    : unknown;
export interface SelectOptions extends SelectFields, WithoutDecoder {}

/**
 * What `create` writes, and its clauses. What is written goes in the options, as `content` or
 * `patch`, one of them: as a parameter of its own in front of them it would swallow an options
 * object passed in its place, and the decoder in it would be sent as content and dropped
 * (decision 36). A key the options do not have is refused, so a record passed as options does
 * not compile.
 */
export type ContentFields = CreateClauses & (NoWriting | Writing<"content"> | Writing<"patch">);
export type ContentOptions = ContentFields & WithoutDecoder;

/** What `update` and `upsert` write, by one of `content`, `merge`, `replace` or `patch`. */
export type UpdateFields = ConditionClauses &
    (NoWriting | Writing<"content"> | Writing<"merge"> | Writing<"replace"> | Writing<"patch">);
export type UpdateOptions = UpdateFields & WithoutDecoder;

/** `insert` has nothing to do without content, so here it is required. */
export interface InsertFields extends InsertClauses {
    readonly content: unknown;
}
export interface InsertOptions extends InsertFields, WithoutDecoder {}

/** The content of an edge goes in the options, so that options are never read as content. */
export interface RelateFields extends WriteClauses {
    readonly content?: unknown;
}
export interface RelateOptions extends RelateFields, WithoutDecoder {}

/**
 * `functionVersion` names a SurrealML model version (before 4.0) or a silo version.
 * It is required on those calls. Other functions ignore the RPC version, so passing one
 * to them fails with `SurrealEncodeError` before dispatch.
 */
export interface RunFields {
    readonly functionVersion?: string;
}
export interface RunOptions extends RunFields, WithoutDecoder {}

/** `delete`'s clauses. It answers with what it deleted, `output: "before"`, unless asked otherwise. */
export interface DeleteFields extends WriteClauses {}
export interface DeleteOptions extends DeleteFields, WithoutDecoder {}

export interface RowStreamFields extends QueryFields {
    /**
     * How many rows to buffer for a slow reader, by Effect's `Stream.buffer`: when the buffer is
     * full, reading stops until the reader takes a row, so no row is lost and the stream does not
     * fail. The producer feeding the buffer holds up to as many again while it waits. Without it
     * nothing is buffered here, and what the transport holds for a streamed query is bounded by
     * the transport.
     */
    readonly bufferRows?: number;
}
export interface RowStreamOptions extends RowStreamFields, WithoutDecoder {}

/**
 * One chunk of a streamed query of any number of statements, in the order the server sends them:
 * a batch of rows of one statement, the whole value of a statement that is not streamed, the end
 * of a statement, or a statement's failure as the server's error for it. Each names its
 * statement. A failure is a chunk, not the stream's end: the statements after it go on, and a
 * reader that kept the failed statement's rows lets them go.
 */
export type QueryChunk = StreamChunk;

/** A chunk with what its frames reported read into one trace, when they reported any. */
const tracedChunk = (chunk: StreamChunk): QueryChunk => {
    // The transport's own field, which the transport's chunk type does not name: the connection
    // carries what each frame reported, as the server sent it.
    if (chunk.kind === "failed" || !("traces" in chunk) || !Array.isArray(chunk.traces)) {
        return chunk;
    }
    const trace = mergeTraces(chunk.traces);
    return trace === undefined ? chunk : Object.freeze({ ...chunk, trace });
};

/** What one statement of a traced query gave, and what it reported of the graph it walked. */
export type TracedAnswer = StatementAnswer & { readonly trace?: QueryTrace };

/** The kinds of trace to ask for: none asks for every kind. */
export interface TraceFields extends QueryFields {
    readonly kinds?: ReadonlyArray<TraceKind>;
}
export interface TraceOptions extends TraceFields, WithoutDecoder {}

/**
 * `queryStream`'s options. `trace` asks for a trace on the stream's frames, of the kinds listed;
 * an empty list asks for every kind, and without it none is asked for. SurrealDB 4.0 or later:
 * before, nothing is sent and the stream fails with `SurrealUnsupportedFeatureError`.
 */
export interface StreamFields extends QueryFields {
    readonly trace?: ReadonlyArray<TraceKind>;
}
export interface StreamOptions extends StreamFields, WithoutDecoder {}

/**
 * The calls a session and a transaction share. `R` is what every call needs from its
 * surroundings: nothing for a session, and the transaction for the handle of one.
 */
const QueryableTypeId: unique symbol = Symbol.for("surrealdb/Queryable");

/** The two forms of `query` and `gql`, over what each runs. */
export interface QueryCall<In, R> {
    <D extends AnyDecoder>(
        query: In,
        options: QueryFields & WithDecoder<D>,
    ): Answer<D, CallFailure, R>;
    <const O extends QueryOptions = QueryOptions>(
        query: In,
        options?: QueryOptions & O & NoIndexSignature<O> & OnlyKeysOf<O, QueryOptions>,
    ): Effect.Effect<ReadonlyArray<unknown>, CallFailure, R>;
}

export interface Queryable<in out R = never> {
    /**
     * Makes `R` invariant in every type that has this shape, not only between two `Queryable`s,
     * so a transaction's handle cannot be kept as a `Queryable<unknown>`, whose calls need
     * `unknown` and can be given it by any service. It is a type only.
     */
    readonly [QueryableTypeId]: Types.Invariant<R>;
    /** Runs a typed statement (decision 11). */
    readonly execute: Execute<R>;
    /**
     * Runs SurrealQL that is not a typed statement. The answer holds one entry per statement. A
     * list of texts and queries is run as one request, a batch and not a transaction, as 2.2.2's
     * `query([...])` (`QueryList.ts`).
     */
    readonly query: QueryCall<QueryInput, R>;
    /**
     * Runs an ISO GQL (ISO/IEC 39075) query with the server's GQL engine, not its SurrealQL one.
     * Its forms and its answer are `query`'s, but for the list, which 2.2.2's `gql` did not take.
     * A namespace and a database must be selected.
     */
    readonly gql: QueryCall<string | BoundQuery, R>;
    /**
     * Runs SurrealQL and gives what each statement gave, in order: its result, or the server's
     * failure for that statement. A statement that failed does not fail the call, so the answers
     * of the others are kept. The call fails only when there is no answer for each statement.
     */
    readonly queryAnswers: <const O extends QueryOptions = QueryOptions>(
        query: string | BoundQuery,
        options?: QueryOptions & O & NoIndexSignature<O> & OnlyKeysOf<O, QueryOptions>,
    ) => Effect.Effect<ReadonlyArray<StatementAnswer>, CallFailure, R>;
    /**
     * As `queryAnswers`, for an ISO GQL query run by the server's GQL engine: 2.2.2's
     * `gql(text).responses()`.
     */
    readonly gqlAnswers: <const O extends QueryOptions = QueryOptions>(
        query: string | BoundQuery,
        options?: QueryOptions & O & NoIndexSignature<O> & OnlyKeysOf<O, QueryOptions>,
    ) => Effect.Effect<ReadonlyArray<StatementAnswer>, CallFailure, R>;
    /**
     * As `queryAnswers`, and each statement's answer has what it reported of the graph it walked,
     * for the kinds asked for. SurrealDB 4.0 or later: before, nothing is sent and the call fails
     * with `SurrealUnsupportedFeatureError`.
     */
    readonly queryTraced: <const O extends TraceOptions = TraceOptions>(
        query: string | BoundQuery,
        options?: TraceOptions & O & NoIndexSignature<O> & OnlyKeysOf<O, TraceOptions>,
    ) => Effect.Effect<
        ReadonlyArray<TracedAnswer>,
        CallFailure | SurrealUnsupportedFeatureError,
        R
    >;
    /**
     * Runs SurrealQL of any number of statements and streams every statement's chunks as the
     * server sends them. A statement's failure is a chunk, and the stream goes on. Ending the
     * stream early asks the server to stop, where the server supports it.
     */
    readonly queryStream: <const O extends StreamOptions = StreamOptions>(
        query: string | BoundQuery,
        options?: StreamOptions & O & NoIndexSignature<O> & OnlyKeysOf<O, StreamOptions>,
    ) => Stream.Stream<
        QueryChunk,
        CallFailure | SurrealUnsupportedFeatureError,
        R | Capability.Streaming
    >;
    /**
     * Runs SurrealQL of any number of statements and streams each statement once it is final,
     * with all of its rows, as 2.2.2's `statements()`. A statement that fails fails the stream
     * with its error. Ending the stream early asks the server to stop, where it supports it.
     */
    readonly queryStatements: <const O extends StreamOptions = StreamOptions>(
        query: string | BoundQuery,
        options?: StreamOptions & O & NoIndexSignature<O> & OnlyKeysOf<O, StreamOptions>,
    ) => Stream.Stream<
        StatementResult,
        CallFailure | SurrealUnsupportedFeatureError,
        R | Capability.Streaming
    >;
    /**
     * Runs one statement and streams its rows as the server sends them. Ending the stream early
     * asks the server to stop, where the server supports it.
     */
    readonly queryRows: {
        <D extends AnyDecoder>(
            query: string | BoundQuery,
            options: RowStreamFields & WithDecoder<D>,
        ): Stream.Stream<
            Decoded<D>,
            CallFailure | SurrealUnsupportedFeatureError | SurrealDecodeError,
            DecoderServices<D> | R | Capability.Streaming
        >;
        <const O extends RowStreamOptions = RowStreamOptions>(
            query: string | BoundQuery,
            options?: RowStreamOptions & O & NoIndexSignature<O> & OnlyKeysOf<O, RowStreamOptions>,
        ): Stream.Stream<
            unknown,
            CallFailure | SurrealUnsupportedFeatureError,
            R | Capability.Streaming
        >;
    };
    readonly select: {
        <D extends AnyDecoder, const O extends SelectFields = SelectFields>(
            what: RecordTarget,
            options: SelectFields & WithDecoder<D> & O & OneSelection<O>,
        ): Answer<D, CallFailure, R>;
        <const O extends SelectOptions = SelectOptions>(
            what: RecordTarget,
            options?: SelectOptions &
                O &
                NoIndexSignature<O> &
                OnlyKeysOf<O, SelectOptions> &
                OneSelection<O>,
        ): Effect.Effect<unknown, CallFailure, R>;
    };
    readonly create: {
        <D extends AnyDecoder>(
            what: CreateTarget,
            options: ContentFields & WithDecoder<D>,
        ): Answer<D, CallFailure, R>;
        <const O extends ContentOptions = ContentOptions>(
            what: CreateTarget,
            options?: ContentOptions & O & NoIndexSignature<O> & OnlyKeysOf<O, ContentOptions>,
        ): Effect.Effect<unknown, CallFailure, R>;
    };
    readonly upsert: {
        <D extends AnyDecoder>(
            what: RecordTarget,
            options: UpdateFields & WithDecoder<D>,
        ): Answer<D, CallFailure, R>;
        <const O extends UpdateOptions = UpdateOptions>(
            what: RecordTarget,
            options?: UpdateOptions & O & NoIndexSignature<O> & OnlyKeysOf<O, UpdateOptions>,
        ): Effect.Effect<unknown, CallFailure, R>;
    };
    readonly update: Queryable<R>["upsert"];
    readonly insert: {
        <D extends AnyDecoder>(
            into: Table,
            options: InsertFields & WithDecoder<D>,
        ): Answer<D, CallFailure, R>;
        <const O extends InsertOptions>(
            into: Table,
            options: InsertOptions & O & NoIndexSignature<O> & OnlyKeysOf<O, InsertOptions>,
        ): Effect.Effect<unknown, CallFailure, R>;
    };
    readonly delete: {
        <D extends AnyDecoder>(
            what: RecordTarget,
            options: DeleteFields & WithDecoder<D>,
        ): Answer<D, CallFailure, R>;
        <const O extends DeleteOptions = DeleteOptions>(
            what: RecordTarget,
            options?: DeleteOptions & O & NoIndexSignature<O> & OnlyKeysOf<O, DeleteOptions>,
        ): Effect.Effect<unknown, CallFailure, R>;
    };
    readonly relate: {
        <D extends AnyDecoder>(
            from: RecordId,
            edge: Table | RecordId,
            to: RecordId,
            options: RelateFields & WithDecoder<D>,
        ): Answer<D, CallFailure, R>;
        /**
         * 2.2.2's list form (ruling 11 of the second review): an edge from each record of `from`
         * to each of `to`, in a table, since one edge id cannot name many edges. The answer is
         * the list of edges, as `RELATE` without `ONLY` gives it.
         */
        <D extends AnyDecoder>(
            from: RecordId | ReadonlyArray<RecordId>,
            edge: Table,
            to: RecordId | ReadonlyArray<RecordId>,
            options: RelateFields & WithDecoder<D>,
        ): Answer<D, CallFailure, R>;
        <const O extends RelateOptions = RelateOptions>(
            from: RecordId,
            edge: Table | RecordId,
            to: RecordId,
            options?: RelateOptions & O & NoIndexSignature<O> & OnlyKeysOf<O, RelateOptions>,
        ): Effect.Effect<unknown, CallFailure, R>;
        <const O extends RelateOptions = RelateOptions>(
            from: RecordId | ReadonlyArray<RecordId>,
            edge: Table,
            to: RecordId | ReadonlyArray<RecordId>,
            options?: RelateOptions & O & NoIndexSignature<O> & OnlyKeysOf<O, RelateOptions>,
        ): Effect.Effect<unknown, CallFailure, R>;
    };
    /**
     * The record of the record user the session is signed in as, `$auth`. A system user has none.
     * The user must be allowed to select its own record.
     */
    readonly auth: {
        <D extends AnyDecoder>(options: WithDecoder<D>): Answer<D, CallFailure, R>;
        (): Effect.Effect<unknown, CallFailure, R>;
    };
    /**
     * Calls a function by its name with its arguments, and answers with what it returned: a
     * built-in, a `fn::` function, a model (`ml::`, before SurrealDB 4.0) or a silo package
     * function (`silo::`), the last two at the version `functionVersion` names. A session sends
     * the server's own `run`. A transaction sends the same call as one SurrealQL statement, which
     * runs inside it, since the server's `run` cannot join a transaction.
     */
    readonly run: RunCall<R>;
    /**
     * The custom API endpoints the database defines (`DEFINE API`), typed by `TPaths`. Building
     * the value sends nothing; each of its calls is an operation of this session or transaction.
     */
    readonly api: <TPaths = DefaultPaths>(options?: ApiOptions) => SurrealApi<TPaths, R>;
}

/**
 * The forms of `run`. A version is for a model or a silo function, which must have one, and the
 * forms that take `functionVersion` may fail with `SurrealUnsupportedFeatureError`: a model where
 * the server has no SurrealML.
 */
export interface RunCall<R> {
    <D extends AnyDecoder>(
        name: string,
        args: ReadonlyArray<unknown>,
        options: WithDecoder<D> & { readonly functionVersion?: never },
    ): Answer<D, CallFailure, R>;
    <D extends AnyDecoder>(
        name: string,
        args: ReadonlyArray<unknown>,
        options: RunFields & WithDecoder<D>,
    ): Answer<D, CallFailure | SurrealUnsupportedFeatureError, R>;
    <const O extends RunOptions = RunOptions>(
        name: string,
        args?: ReadonlyArray<unknown>,
        options?: WithoutDecoder &
            RunFields &
            O &
            NoIndexSignature<O> &
            OnlyKeysOf<O, RunOptions> & { readonly functionVersion?: never },
    ): Effect.Effect<unknown, CallFailure, R>;
    <const O extends RunOptions = RunOptions>(
        name: string,
        args: ReadonlyArray<unknown> | undefined,
        options?: WithoutDecoder & RunFields & O & NoIndexSignature<O> & OnlyKeysOf<O, RunOptions>,
    ): Effect.Effect<unknown, CallFailure | SurrealUnsupportedFeatureError, R>;
}

// ---------------------------------------------------------------------------------------------
// The implementation
// ---------------------------------------------------------------------------------------------

/** The options of every form of every operation, as the one implementation reads them. */
interface AnyOptions extends AnyClauses {
    readonly kinds?: ReadonlyArray<TraceKind> | undefined;
    readonly trace?: ReadonlyArray<TraceKind> | undefined;
    readonly decoder?: AnyDecoder | undefined;
    readonly bindings?: Bindings | undefined;
    readonly bufferRows?: number | undefined;
    readonly functionVersion?: string | undefined;
}

declare const DecoderOutputId: unique symbol;

/**
 * What a decoder gave, inside the body of an operation: a type only, which nothing else has. The
 * public signature says what it is, `Decoded<D>` or `unknown`. Inside the body it is opaque, so a
 * body that answers with anything but the decoder's output has another success type, and the
 * check of its body (`body.ts`) refuses it.
 */
interface DecoderOutput {
    readonly [DecoderOutputId]: typeof DecoderOutputId;
}

/** The decoder that keeps an answer as it is. */
const keep = (input: unknown) => Effect.succeed(input);

/**
 * The decoder of a call, read from its options when it runs: a decoder that is there is used,
 * whichever form the compiler chose (decision 36), and the answer is kept as it is otherwise.
 */
const decoderOf = (
    options: AnyOptions | undefined,
): Effect.Effect<Decode<DecoderOutput, AnyDecoderServices>> =>
    // Type assertion, at a boundary: what a decoder gives is `unknown` here and its services are
    // the widest decoder's; they are made the opaque `DecoderOutput` and `AnyDecoderServices`,
    // which only this function gives, so that the check of each body can tell the decoder's
    // output and services from any other answer or service.
    (options?.decoder === undefined
        ? Effect.succeed(keep)
        : load(options.decoder)) as Effect.Effect<Decode<DecoderOutput, AnyDecoderServices>>; // type assertion: see the comment above

declare const DecoderServicesId: unique symbol;

/**
 * The services of the decoder, inside the body of an operation: a type only, which nothing else
 * has, as `DecoderOutput` is. The public signature says what they are, `DecoderServices<D>` or
 * none. Inside the body they are opaque, not the `NonNullable<unknown>` of the widest decoder,
 * which would absorb any other service the body came to need; so the check of a body sees one.
 */
interface AnyDecoderServices {
    readonly [DecoderServicesId]: typeof DecoderServicesId;
}

/** Whether `insert` was given its table, or only its options. */
const isTable = (value: unknown): value is Table => value instanceof Table;

/** The name of a function `run` may call: a built-in one, or `fn::` and its path (2.2.2). */
const functionName = /^[a-zA-Z0-9_]+(?:::[a-zA-Z0-9_]+)*$/;

/** What 2.2.2 took for a function's version (`query/run.ts`): digits and dots. */
const functionVersion = /^[0-9]+(?:\.[0-9]+)*$/;

/** A version on an ordinary function would be ignored by the server. */
const validVersion = (name: string, version: string | undefined): boolean => {
    const model = name.startsWith("ml::");
    const silo = name.startsWith("silo::");
    if (version === undefined) return !model && !silo;
    if (typeof version !== "string" || !functionVersion.test(version)) return false;
    return model || (silo && version.split(".").length === 3);
};

/**
 * What `run` checks before anything is sent, on either path: the arguments are a list, the name
 * is one `run` may call, and the version is one the function takes. A model is refused where the
 * server has no SurrealML.
 */
const checkedCall = (route: Route, name: string, args: unknown, version: string | undefined) =>
    Effect.gen(function* () {
        if (!Array.isArray(args)) {
            return yield* new SurrealEncodeError({
                path: "args",
                cause: { reason: "not-a-list", args },
            });
        }
        if (typeof name !== "string" || !functionName.test(name)) {
            return yield* new SurrealEncodeError({
                path: "name",
                cause: { reason: "invalid-function-name", name },
            });
        }
        if (!validVersion(name, version)) {
            return yield* new SurrealEncodeError({
                path: "version",
                cause: { reason: "invalid-function-version", version },
            });
        }
        if (name.startsWith("ml::")) yield* requireFeature(route, "surreal-ml");
    });

/**
 * A call of a function as one statement, `name<version>(args)`, as 2.2.2 wrote it (`query/run.ts`).
 * The name and the version are text that `checkedCall` accepted; each argument is a binding.
 */
const functionCallOf = (
    name: string,
    version: string | undefined,
    args: ReadonlyArray<unknown>,
): BoundQuery =>
    args
        .reduce<BoundQuery>(
            (query, arg, index) => query.append(index === 0 ? surql`${arg}` : surql`, ${arg}`),
            new BoundQuery(version === undefined ? `${name}(` : `${name}<${version}>(`),
        )
        .append(")");

/** A session's `run`: the server's own call, which answers one value and joins no transaction. */
export const runOn = (route: Route): Session["run"] => {
    const run = operation("run")(function* (
        name: string,
        args: ReadonlyArray<unknown> = [],
        options?: AnyOptions,
    ) {
        const version = options?.functionVersion;
        yield* checkedCall(route, name, args, version);
        const decode = yield* decoderOf(options);
        const result = yield* send(route, "run", [name, version ?? null, args]);
        return yield* decode(result, 0);
    });
    const checked = run satisfies Exactly<
        typeof run,
        DecoderOutput,
        CallFailure | SurrealUnsupportedFeatureError | SurrealDecodeError,
        AnyDecoderServices
    >;
    // Type assertion at the overload boundary: the checked body reads the caller's decoder.
    return checked as Session["run"];
};

/**
 * The calls of one session or transaction. `R` is what each call needs from its surroundings: it
 * is a type only, and the route's `admit` is what refuses a call at run time.
 *
 * The public type of each operation is a set of overloads, which the one function behind it
 * cannot be declared with. So each is written once with the options every form can pass, and
 * given its public type at one commented boundary, after its body is checked to answer, fail and
 * need exactly what the widest form declares (`body.ts`, `typecheck/client/body.ts`). What a
 * caller sees is proved by the type tests of `typecheck/client/surface.ts`; that the
 * implementation uses a decoder that the compiler did not see is `unit/client/decoder.test.ts`.
 */
export const queryable = <R>(route: Route): Queryable<R> => {
    /** Runs one statement's text and gives its answer, decoded when the call has a decoder. */
    const one = (query: BoundQuery, options: AnyOptions | undefined) =>
        Effect.gen(function* () {
            const decode = yield* decoderOf(options);
            const text = yield* render(query);
            const results = yield* Effect.flatMap(
                send(route, "query", [text.query, text.bindings]),
                resultsOf,
            );
            return yield* decode(results[0], 0);
        });

    /** `query` and `gql`: the text sent by its method, and the whole answer decoded at once. */
    const queryBy = (method: "query" | "gql") =>
        operation(method)(function* (query: QueryInput, options?: AnyOptions) {
            const decode = yield* decoderOf(options);
            const text = yield* render(yield* composed(query), options?.bindings);
            const results = yield* Effect.flatMap(
                send(route, method, [text.query, text.bindings]),
                resultsOf,
            );
            // The decoder sees every statement's result.
            return yield* decode(results, 0);
        });
    const query = queryBy("query");
    const gql = queryBy("gql");

    /** `queryAnswers` and `gqlAnswers`: the text sent by its method, each statement's answer. */
    const answersBy = (method: "query" | "gql") =>
        operation(method === "query" ? "queryAnswers" : "gqlAnswers")(function* (
            query: string | BoundQuery,
            options?: AnyOptions,
        ) {
            const text = yield* render(query, options?.bindings);
            return yield* Effect.flatMap(
                send(route, method, [text.query, text.bindings]),
                readAnswers,
            );
        });
    const queryAnswers = answersBy("query");
    const gqlAnswers = answersBy("gql");

    const queryTraced = operation("queryTraced")(function* (
        query: string | BoundQuery,
        options?: AnyOptions,
    ) {
        yield* requireFeature(route, "query-trace");
        const text = yield* render(query, options?.bindings);
        const trace = traceKindsOf(options?.kinds ?? []);
        const raw = yield* send(route, "query", [text.query, text.bindings, { trace }]);
        const answers = yield* readAnswers(raw);
        // `readAnswers` read the answer as a list of one entry per statement.
        const entries: ReadonlyArray<unknown> = Array.isArray(raw) ? raw : [];
        return Object.freeze(
            answers.map((answer, statement): TracedAnswer => {
                // A failed statement has no trace, as 2.2.2 read one only of a statement that ran.
                if (!answer.ok) return answer;
                const entry = entries[statement];
                const read = readTrace(
                    typeof entry === "object" && entry !== null && "trace" in entry
                        ? entry.trace
                        : undefined,
                );
                return read === undefined ? answer : Object.freeze({ ...answer, trace: read });
            }),
        );
    });

    /**
     * The chunks of one streamed `query` call, once the capability is known to be this route's
     * own and the call is admitted. Nothing is sent before.
     */
    const chunksOf = (query: string | BoundQuery, options: AnyOptions | undefined) =>
        Effect.gen(function* () {
            const streaming = yield* Capability.Streaming;
            if (!sameConnection(route, streaming)) {
                return yield* new SurrealUsageError({ reason: "other-connection" });
            }
            const began = yield* Clock.currentTimeMillis;
            yield* admitted(route);
            const text = yield* render(query, options?.bindings);
            // A trace is asked for only when given, of a server that can give one, as 2.2.2's
            // `queryParams` asked for it.
            if (options?.trace !== undefined) yield* requireFeature(route, "query-trace");
            const params =
                options?.trace === undefined
                    ? [text.query, text.bindings]
                    : [text.query, text.bindings, { trace: traceKindsOf(options.trace) }];
            const made = callOf(route, "query", params);
            // The admission again, as the transport writes the call, as `send` carries it: a
            // stream that waited for a connection may have outlived its session (decision 33).
            const streamed = (call: Call) =>
                route.recheck === undefined
                    ? streaming.stream(call)
                    : streaming.stream({ ...call, recheck: route.recheck });
            // A server that can stream, by its version, and refused this stream before it began,
            // or a socket that has learnt it cannot, never ran it: it is answered buffered, as
            // 2.2.2 answered it, within the same deadline. A server too old to stream is refused
            // by its version (decision 30).
            const write = (call: Call) =>
                Stream.catchTag(
                    streamed(call),
                    "SurrealUnsupportedFeatureError",
                    (
                        refused,
                    ): Stream.Stream<StreamChunk, CallFailure | SurrealUnsupportedFeatureError> =>
                        route.transport.supports("query-streaming")
                            ? Stream.unwrap(
                                  Effect.map(
                                      Effect.flatMap(send(route, "query", params), chunksOfAnswer),
                                      (chunks) => Stream.fromIterable(chunks),
                                  ),
                              )
                            : Stream.fail(refused),
                );
            // A limit of `withRequestTimeout` replaces the configured one (ruling 2 of the second
            // review).
            const limit = (yield* Effect.service(CurrentRequestTimeout)) ?? route.requestTimeout;
            if (limit === undefined) return write(made);
            // One deadline over the wait for the start and the stream (decision 19): what the
            // wait left of the request timeout is the call's own `timeout`, and the client stops a
            // stream its transport does not end by then, as it stops a plain call (`Surreal.ts`).
            // The call was handed over, so it may have been sent.
            const waited = (yield* Clock.currentTimeMillis) - began;
            const left = Duration.millis(Math.max(0, Duration.toMillis(limit) - waited));
            return Stream.merge(
                write({ ...made, timeout: left }),
                Stream.drain(
                    Stream.fromEffect(
                        Effect.andThen(
                            Effect.sleep(left),
                            Effect.fail(new SurrealTimeoutError({ sent: true })),
                        ),
                    ),
                ),
                { haltStrategy: "left" },
            );
        });

    const queryStream = (query: string | BoundQuery, options?: AnyOptions) =>
        Stream.unwrap(
            Effect.map(chunksOf(query, options), (chunks) =>
                // Admitted again before each chunk, as each row of `queryRows` is.
                Stream.mapEffect(chunks, (chunk) => Effect.as(route.admit, tracedChunk(chunk))),
            ),
        ).pipe(Stream.withSpan("surrealdb.queryStream", { kind: "client" }));

    const queryStatements = (query: string | BoundQuery, options?: AnyOptions) =>
        Stream.unwrap(
            Effect.map(chunksOf(query, options), (chunks) =>
                // Admitted again before each statement, as each chunk of `queryStream` is.
                Stream.mapEffect(statementsOf(Stream.map(chunks, tracedChunk)), (statement) =>
                    Effect.as(route.admit, statement),
                ),
            ),
        ).pipe(Stream.withSpan("surrealdb.queryStatements", { kind: "client" }));

    const queryRows = (query: string | BoundQuery, options?: AnyOptions) =>
        Stream.unwrap(
            Effect.gen(function* () {
                const chunks = yield* chunksOf(query, options);
                const decode = yield* decoderOf(options);
                // In statement order, as 2.2.2's `rows()` gives them.
                const rows = rowsInOrder(chunks);
                const buffered =
                    options?.bufferRows === undefined
                        ? rows
                        : Stream.buffer(rows, { capacity: options.bufferRows });
                // Admitted again before each row: a stream pulled after its transaction ended, or
                // after its session was detached, gives nothing more (decision 33).
                return Stream.mapEffect(buffered, (row) =>
                    Effect.andThen(route.admit, decode(row, 0)),
                );
            }),
        ).pipe(Stream.withSpan("surrealdb.queryRows", { kind: "client" }));

    const select = operation("select")(function* (what: RecordTarget, options?: AnyOptions) {
        yield* annotate({ target: what });
        return yield* one(yield* selectOf(what, options), options);
    });

    /** `CREATE`, `UPSERT` and `UPDATE`: the record or table, what is written, and the clauses. */
    const write = (
        verb: "CREATE" | "UPSERT" | "UPDATE",
        what: RecordTarget,
        options?: AnyOptions,
    ) =>
        Effect.gen(function* () {
            yield* annotate({ target: what });
            return yield* one(yield* writeOf(verb, what, options), options);
        });

    const create = operation("create")(function* (what: RecordTarget, options?: AnyOptions) {
        return yield* write("CREATE", what, options);
    });
    const upsert = operation("upsert")(function* (what: RecordTarget, options?: AnyOptions) {
        return yield* write("UPSERT", what, options);
    });
    const update = operation("update")(function* (what: RecordTarget, options?: AnyOptions) {
        return yield* write("UPDATE", what, options);
    });

    /**
     * `insert(into, options)`, and the facade's `insert(data)` as `insert(options)` with no table:
     * `INSERT` without `INTO`, each record in the table of its id, which the server requires.
     */
    const insert = operation("insert")(function* (into: Table | AnyOptions, options?: AnyOptions) {
        if (!isTable(into)) return yield* one(yield* insertOf(undefined, into), into);
        yield* annotate({ target: into });
        return yield* one(yield* insertOf(into, options ?? {}), options);
    });

    /**
     * `run` as one statement, which joins the transaction the route's calls run in. A session's own
     * `run` replaces this one with the server's call (`runOn`).
     */
    const run = operation("run")(function* (
        name: string,
        args: ReadonlyArray<unknown> = [],
        options?: AnyOptions,
    ) {
        const version = options?.functionVersion;
        yield* checkedCall(route, name, args, version);
        return yield* one(functionCallOf(name, version, args), options);
    });

    const remove = operation("delete")(function* (what: RecordTarget, options?: AnyOptions) {
        yield* annotate({ target: what });
        return yield* one(yield* deleteOf(what, options), options);
    });

    const relate = operation("relate")(function* (
        from: RecordId | ReadonlyArray<RecordId>,
        edge: Table | RecordId,
        to: RecordId | ReadonlyArray<RecordId>,
        options?: AnyOptions,
    ) {
        yield* annotate({ target: edge });
        return yield* one(yield* relateOf(from, edge, to, options), options);
    });

    const auth = operation("auth")(function* (options?: AnyOptions) {
        return yield* one(new BoundQuery("SELECT * FROM ONLY $auth"), options);
    });

    // Each body is checked first: what the compiler infers of its answer, its error and its
    // services must be exactly what the widest of its forms declares (`body.ts`).
    type Out = DecoderOutput;
    type Decoding = CallFailure | SurrealDecodeError;
    type Versioned = CallFailure | SurrealUnsupportedFeatureError;
    const checked = {
        query: query satisfies Exactly<typeof query, Out, Decoding, AnyDecoderServices>,
        gql: gql satisfies Exactly<typeof gql, Out, Decoding, AnyDecoderServices>,
        queryAnswers: queryAnswers satisfies Exactly<
            typeof queryAnswers,
            ReadonlyArray<StatementAnswer>,
            CallFailure,
            never
        >,
        gqlAnswers: gqlAnswers satisfies Exactly<
            typeof gqlAnswers,
            ReadonlyArray<StatementAnswer>,
            CallFailure,
            never
        >,
        queryTraced: queryTraced satisfies Exactly<
            typeof queryTraced,
            ReadonlyArray<TracedAnswer>,
            Versioned,
            never
        >,
        queryStream: queryStream satisfies Exactly<
            typeof queryStream,
            QueryChunk,
            Versioned,
            Capability.Streaming
        >,
        queryStatements: queryStatements satisfies Exactly<
            typeof queryStatements,
            StatementResult,
            Versioned,
            Capability.Streaming
        >,
        queryRows: queryRows satisfies Exactly<
            typeof queryRows,
            Out,
            Versioned | SurrealDecodeError,
            AnyDecoderServices | Capability.Streaming
        >,
        select: select satisfies Exactly<typeof select, Out, Decoding, AnyDecoderServices>,
        create: create satisfies Exactly<typeof create, Out, Decoding, AnyDecoderServices>,
        upsert: upsert satisfies Exactly<typeof upsert, Out, Decoding, AnyDecoderServices>,
        update: update satisfies Exactly<typeof update, Out, Decoding, AnyDecoderServices>,
        insert: insert satisfies Exactly<typeof insert, Out, Decoding, AnyDecoderServices>,
        delete: remove satisfies Exactly<typeof remove, Out, Decoding, AnyDecoderServices>,
        relate: relate satisfies Exactly<typeof relate, Out, Decoding, AnyDecoderServices>,
        auth: auth satisfies Exactly<typeof auth, Out, Decoding, AnyDecoderServices>,
        run: run satisfies Exactly<
            typeof run,
            Out,
            Versioned | SurrealDecodeError,
            AnyDecoderServices
        >,
    };
    // Each type assertion below gives one checked body the public type of its operation: the
    // overloads, and the route's `R`, which no body needs at run time.
    const calls = {
        // The type of the region or the session, as the invariant witness every `Queryable` holds.
        [QueryableTypeId]: (r: R): R => r,
        execute: executeOn<R>(route),
        query: checked.query as Queryable<R>["query"],
        gql: checked.gql as Queryable<R>["gql"],
        queryAnswers: checked.queryAnswers,
        gqlAnswers: checked.gqlAnswers,
        queryTraced: checked.queryTraced,
        queryStream: checked.queryStream,
        queryStatements: checked.queryStatements,
        queryRows: checked.queryRows as Queryable<R>["queryRows"],
        select: checked.select as Queryable<R>["select"],
        create: checked.create as Queryable<R>["create"],
        upsert: checked.upsert as Queryable<R>["upsert"],
        update: checked.update as Queryable<R>["update"],
        insert: checked.insert as Queryable<R>["insert"],
        delete: checked.delete as Queryable<R>["delete"],
        relate: checked.relate as Queryable<R>["relate"],
        auth: checked.auth as Queryable<R>["auth"],
        run: checked.run as Queryable<R>["run"],
        api: <TPaths>(options?: ApiOptions) => apiOf<TPaths, R>(route, options),
    } satisfies Queryable<R>;
    return Object.freeze(calls);
};

/**
 * The facade's public types (decision 14): the client's operations, each returning a native
 * `Promise` or an async iterable in place of an `Effect` or a `Stream`.
 *
 * Every operation keeps the client's own types: the same arguments, the same forms with and
 * without a decoder, in the same order (decision 36), the same success, and the same error union,
 * which the Promise's type names (`Failures`). Each method also takes a `signal` and a `timeout`.
 *
 * What the client says in its requirements, the facade says in its type, because a Promise has no
 * requirements to say it in. `S` is what the client's layer provided beside `Surreal`:
 *
 * - An operation whose capability is not in `S` is not callable. In its place is a
 *   `MissingCapability`, whose name says which. A live query over HTTP does not compile.
 * - A decoder, or a statement's hook, whose services are not in `S` does not fit: the facade
 *   has nowhere to take them from.
 */

import type {
    AnyDecoder,
    ApiEndpointFailure,
    ApiEndpointOptions,
    ApiOptions,
    Auth,
    Bindings,
    BoundQuery,
    BufferKeysOf,
    CallFailure,
    Capability,
    Classifier,
    ConnectionStatus,
    ContentFields,
    ContentOptions,
    CreateTarget,
    Database,
    DateTime,
    Decoded,
    DecoderServices,
    DefaultPaths,
    DeleteFields,
    DeleteOptions,
    Duration,
    ExecuteFailure,
    ExportFailure,
    ExportOptions,
    ExprLike,
    ImportFailure,
    ImportInput,
    ImportOptions,
    InsertClauses,
    InsertFields,
    InsertOptions,
    Jsonify,
    LiveEvent,
    LiveFields,
    LiveOfFields,
    LiveOfOptions,
    LiveOptions,
    LiveQueryId,
    MlExportOptions,
    ModelExportFailure,
    ModelExportOptions,
    Namespace,
    NeedsOf,
    NoIndexSignature,
    OnlyKeysOf,
    Output,
    Patch,
    QueryChunk,
    QueryFields,
    QueryInput,
    QueryOptions,
    RecordId,
    RecordIdRange,
    RecordIdValue,
    RecordTarget,
    RelateFields,
    RelateOptions,
    RenewalFailure,
    RequestTimeoutLimit,
    RowStreamFields,
    RowStreamOptions,
    RunFields,
    RunOptions,
    SelectFields,
    SelectOptions,
    ServerFeature,
    SessionFailure,
    SessionId,
    SessionOptions,
    SignInFailure,
    SqlExportOptions,
    SqlOptions,
    SqlResult,
    SqlStatements,
    StartupFailure,
    Statement,
    StatementAnswer,
    StatementResult,
    StreamOptions,
    StringRecordId,
    Surreal,
    SurrealDecodeError,
    SurrealExpressionError,
    SurrealLiveClosedError,
    SurrealUnsupportedFeatureError,
    Table,
    TracedAnswer,
    TraceOptions,
    TransactionFailure,
    UpdateFields,
    UpdateOptions,
    Using,
    ValueOf,
    WithDecoder,
    WithoutDecoder,
    Work,
    WriteClauses,
} from "@surrealdb/effect";
import type * as Effect from "effect/Effect";
import type { PromiseApi } from "./api.ts";
import type { SurrealIterable } from "./iterate.ts";
import type {
    AccessTokenInput,
    CredentialsInput,
    LiveQueryIdInput,
    NameInput,
    PromiseTransactionOptions,
    ProvidedAuthInput,
    RefreshableTokensInput,
    TokensInput,
    UsingInput,
} from "./plain.ts";
import type { CallOptions, SurrealPromise } from "./run.ts";
import type { AccessToken, Tokens } from "./secret.ts";
import type * as Transport from "./transport.ts";

// ---------------------------------------------------------------------------------------------
// What stands in for an operation the layer cannot serve
// ---------------------------------------------------------------------------------------------

/**
 * In place of an operation whose capability the client's layer did not provide. It has no call
 * signature, so a call does not compile, and the compiler's message names the capability.
 */
export interface MissingCapability<Name extends Capability.Name> {
    readonly "~surrealdb/missing capability": Name;
}

/** In place of a decoder or a statement that needs services the client's layer did not provide. */
export interface MissingService<R> {
    readonly "~surrealdb/missing service": R;
}

/** The operation `F` when `S` holds the capability `C`, and `MissingCapability` otherwise. */
export type Gate<S, C, Name extends Capability.Name, F> = [C] extends [S]
    ? F
    : MissingCapability<Name>;

/** Nothing when `S` holds every service of `R`, and what is missing otherwise. */
export type Within<R, S> = [R] extends [S] ? unknown : MissingService<Exclude<R, S>>;

/**
 * Refuses every key of `O` that `Allowed` does not name. A form without a decoder infers its
 * options as `O`, which lifts the compiler's check of excess keys, so this puts it back. A type
 * with a string index signature, such as `Record<string, unknown>`, could hold anything,
 * a decoder among it, and every one of its keys is refused (decision 36).
 */
export type Only<O, Allowed> = {
    readonly [K in Exclude<keyof O, keyof Allowed>]: never;
};

/** The options of a form without a decoder: what it allows, exactly. */
export type Form<O, Allowed> = Allowed & O & Only<O, Allowed>;

/** The options of a call that takes nothing but `signal` and `timeout`. */
export type Plain = CallOptions & WithoutDecoder;

type Target = Table | RecordId;
type Query = string | BoundQuery;

// ---------------------------------------------------------------------------------------------
// Builders: 2.2.2's chains, each method an option of the operation (decision 9, amended)
// ---------------------------------------------------------------------------------------------

/**
 * A builder: a Promise of the operation's answer `A`, which rejects with `E`, and the chain `M`
 * but the methods `B` names. A method that would set an option a chain already chose, such as a
 * second way of writing the record, is named in `B` once it is called, so it is no longer there.
 *
 * Nothing is sent until the builder is awaited, or its `then`, `catch` or `finally` is called, as
 * in 2.2.2. Each method gives a new builder and leaves the one it was called on as it was.
 */
export type Built<M, A, E, B extends string> = SurrealPromise<A, E> & Omit<M, B>;

/** The builders, by kind. */
export type BuilderKind = "select" | "create" | "update" | "insert" | "write" | "run" | "query";

/**
 * The builder of kind `K` of an answer `A` and failures `E`, without the methods `B` names. `S` is
 * what the client's layer provided, which a query's streams need.
 */
export type BuilderOf<
    K extends BuilderKind,
    A,
    E,
    B extends string = never,
    S = never,
> = K extends "select"
    ? SelectBuilder<A, E, B>
    : K extends "create"
      ? CreateBuilder<A, E, B>
      : K extends "update"
        ? UpdateBuilder<A, E, B>
        : K extends "insert"
          ? InsertBuilder<A, E, B>
          : K extends "write"
            ? WriteBuilder<A, E, B>
            : K extends "run"
              ? RunBuilder<A, E, B>
              : QueryBuilder<A, E, B, S>;

/** What a query has that its answer as JSON values does not: each statement's answer and streams. */
type Unanswered = "responses" | "stream" | "rows" | "statements";

/** What every builder has: the call's own options, by 2.2.2's names, and `json`. */
export interface CallChain<K extends BuilderKind, A, E, B extends string, S = never> {
    /** Abandons the call when aborted: the option `signal`. */
    signal(signal: AbortSignal | undefined): BuilderOf<K, A, E, B, S>;
    /**
     * The call's own request timeout, as the option `requestTimeout`: milliseconds, a duration,
     * or `0` or `"none"` for none, as 2.2.2's `requestTimeout(0)` was.
     */
    requestTimeout(limit: number | RequestTimeoutLimit): BuilderOf<K, A, E, B, S>;
    /**
     * The answer as JSON values, with `jsonify`. A query's `responses` and streams are gone after
     * it: what they give is not made of JSON values.
     */
    json(): BuilderOf<K, Jsonify<A>, E, B | "json" | (K extends "query" ? Unanswered : never), S>;
}

/** The four ways of writing a record, of which a chain takes one. */
type Writings = "content" | "merge" | "replace" | "patch";

/** `select`'s chain. */
export interface SelectChain<A, E, B extends string> extends CallChain<"select", A, E, B> {
    /** The fields to select: `SELECT fields`. */
    fields(...fields: ReadonlyArray<string>): SelectBuilder<A, E, B | "fields" | "value">;
    /** The one field to select: `SELECT VALUE field`. */
    value(field: string): SelectBuilder<A, E, B | "fields" | "value">;
    /** The condition: a query made with `surql`, or an expression, written before it is sent. */
    where(condition: BoundQuery): SelectBuilder<A, E, B>;
    where(condition: ExprLike): SelectBuilder<A, E | SurrealExpressionError, B>;
    start(start: number): SelectBuilder<A, E, B>;
    limit(limit: number): SelectBuilder<A, E, B>;
    fetch(...fields: ReadonlyArray<string>): SelectBuilder<A, E, B>;
    version(version: DateTime): SelectBuilder<A, E, B>;
    /** SurrealQL's `TIMEOUT`, the option `serverTimeout`: how long the server may take. */
    timeout(timeout: Duration): SelectBuilder<A, E, B>;
}
export type SelectBuilder<A, E, B extends string = never> = Built<SelectChain<A, E, B>, A, E, B>;

/** `create`'s chain. */
export interface CreateChain<A, E, B extends string> extends CallChain<"create", A, E, B> {
    content(content: unknown): CreateBuilder<A, E, B | Writings>;
    patch(patch: ReadonlyArray<Patch>): CreateBuilder<A, E, B | Writings>;
    output(output: Output): CreateBuilder<A, E, B>;
    /** SurrealQL's `TIMEOUT`, the option `serverTimeout`: how long the server may take. */
    timeout(timeout: Duration): CreateBuilder<A, E, B>;
    version(version: DateTime): CreateBuilder<A, E, B>;
}
export type CreateBuilder<A, E, B extends string = never> = Built<CreateChain<A, E, B>, A, E, B>;

/** The chain of `update` and of `upsert`. */
export interface UpdateChain<A, E, B extends string> extends CallChain<"update", A, E, B> {
    content(content: unknown): UpdateBuilder<A, E, B | Writings>;
    merge(merge: unknown): UpdateBuilder<A, E, B | Writings>;
    replace(replace: unknown): UpdateBuilder<A, E, B | Writings>;
    patch(patch: ReadonlyArray<Patch>): UpdateBuilder<A, E, B | Writings>;
    /** The condition: a query made with `surql`, or an expression, written before it is sent. */
    where(condition: BoundQuery): UpdateBuilder<A, E, B>;
    where(condition: ExprLike): UpdateBuilder<A, E | SurrealExpressionError, B>;
    output(output: Output): UpdateBuilder<A, E, B>;
    /** SurrealQL's `TIMEOUT`, the option `serverTimeout`: how long the server may take. */
    timeout(timeout: Duration): UpdateBuilder<A, E, B>;
}
export type UpdateBuilder<A, E, B extends string = never> = Built<UpdateChain<A, E, B>, A, E, B>;

/** `insert`'s chain. */
export interface InsertChain<A, E, B extends string> extends CallChain<"insert", A, E, B> {
    /** `INSERT RELATION`: the content is edges. */
    relation(): InsertBuilder<A, E, B | "relation">;
    /** `INSERT IGNORE`: a record that exists is left as it is. */
    ignore(): InsertBuilder<A, E, B | "ignore">;
    output(output: Output): InsertBuilder<A, E, B>;
    /** SurrealQL's `TIMEOUT`, the option `serverTimeout`: how long the server may take. */
    timeout(timeout: Duration): InsertBuilder<A, E, B>;
    version(version: DateTime): InsertBuilder<A, E, B>;
}
export type InsertBuilder<A, E, B extends string = never> = Built<InsertChain<A, E, B>, A, E, B>;

/** The chain of `delete` and of `relate`. */
export interface WriteChain<A, E, B extends string> extends CallChain<"write", A, E, B> {
    output(output: Output): WriteBuilder<A, E, B>;
    /** SurrealQL's `TIMEOUT`, the option `serverTimeout`: how long the server may take. */
    timeout(timeout: Duration): WriteBuilder<A, E, B>;
}
export type WriteBuilder<A, E, B extends string = never> = Built<WriteChain<A, E, B>, A, E, B>;

/** `run`'s chain: the call's own options and `json`. */
export interface RunChain<A, E, B extends string> extends CallChain<"run", A, E, B> {}
export type RunBuilder<A, E, B extends string = never> = Built<RunChain<A, E, B>, A, E, B>;

/** The entries of `A`, a list, at `I`, in the order of `I`. */
export type Picked<A, I extends ReadonlyArray<number>> = {
    readonly [K in keyof I]: I[K] extends keyof A ? A[I[K]] : undefined;
};

/**
 * `query`'s chain. `responses` and the streams are there only for a query without a decoder: what
 * they give is not what a decoder of the results reads, so it would be dropped. Each stream is a
 * call of its own, the client's, sent when a loop over it begins: `stream` is `queryStream`, `rows`
 * is `queryRows` and `statements` is `queryStatements`, with the query's text, bindings and
 * options. Each needs a transport that streams (`Capability.Streaming`).
 */
export interface QueryChain<A, E, B extends string, S = never>
    extends CallChain<"query", A, E, B, S> {
    /** The results, as awaiting the query gives them. */
    collect(): SurrealPromise<A, E>;
    /** The results of the statements at `indexes`, in their order. */
    collect<const I extends ReadonlyArray<number>>(...indexes: I): SurrealPromise<Picked<A, I>, E>;
    /** The results, or those at `indexes`, typed `R` as 2.2.2's `collect<R>()`. Nothing checks it. */
    collect<R extends ReadonlyArray<unknown>>(
        ...indexes: ReadonlyArray<number>
    ): SurrealPromise<R, E>;
    /** What each statement answered, failed or not, as `queryAnswers` gives it. */
    responses(): SurrealPromise<ReadonlyArray<StatementAnswer>, E>;
    /** What the statements at `indexes` answered, in their order. */
    responses<const I extends ReadonlyArray<number>>(
        ...indexes: I
    ): SurrealPromise<{ readonly [K in keyof I]: StatementAnswer | undefined }, E>;
    /** Every statement's chunks, as the server sends them: 2.2.2's `stream()`. */
    readonly stream: Gate<
        S,
        Capability.Streaming,
        "streaming",
        () => SurrealIterable<QueryChunk, E | SurrealUnsupportedFeatureError>
    >;
    /** The rows of one statement, as the server sends them: 2.2.2's `rows()`. Nothing checks `R`. */
    readonly rows: Gate<
        S,
        Capability.Streaming,
        "streaming",
        <R = unknown>() => SurrealIterable<R, E | SurrealUnsupportedFeatureError>
    >;
    /** Each statement once it is final, with all of its rows: 2.2.2's `statements()`. */
    readonly statements: Gate<
        S,
        Capability.Streaming,
        "streaming",
        () => SurrealIterable<StatementResult, E | SurrealUnsupportedFeatureError>
    >;
}
export type QueryBuilder<A, E, B extends string = never, S = never> = Built<
    QueryChain<A, E, B, S>,
    A,
    E,
    B
>;

// ---------------------------------------------------------------------------------------------
// 2.2.2's type parameters and its positional data
// ---------------------------------------------------------------------------------------------

type Prettify<T> = { [K in keyof T]: T[K] } & {};

/**
 * 2.2.2's record of a type `T`: `T` with an `id` that is a `RecordId`. A type given to a call, as
 * in `select<Person>(table)`, is the caller's word: nothing checks it, as in 2.2.2. A decoder
 * checks the answer (decision 10).
 */
export type RecordResult<T> = Prettify<
    T extends object
        ? T extends { readonly id: infer Id }
            ? Id extends RecordId
                ? T
                : {
                      readonly id: Id extends RecordIdValue ? RecordId<string, Id> : RecordId;
                  } & Omit<T, "id">
            : { readonly id: RecordId } & T
        : { readonly id: RecordId }
>;

/** `A` when a call was given a type `T`, and `unknown`, the answer of a call without one, when not. */
export type Typed<T, A> = unknown extends T ? unknown : A;

/**
 * A target that names one record. Its table's type is `T` where the call gives none, and any
 * table's id fits where the call gives `T`, as in 2.2.2's `select<Person>(id)`.
 */
type OneRecord<T> = RecordId<string, RecordIdValue, T> | RecordId | StringRecordId;

/**
 * The targets of `What` that name many records: a table, and a range of ids where `What` has one,
 * each of any type where the call gives `T`.
 */
type ManyOf<What, T> =
    | (Table extends What ? Table<string, T> | Table : never)
    | (RecordIdRange extends What
          ? RecordIdRange<string, RecordIdValue, T> | RecordIdRange
          : never);

/** A record's fields as 2.2.2 took them: any of those of `T`, or any object without a type. */
export type Values<T> = unknown extends T ? object : Partial<T>;

declare const given: unique symbol;

/**
 * Bindings whose keys were not inferred, because the call was given its results' type, as in
 * 2.2.2's `query<[Person[]]>(text, { id })`. Their keys are read at run time only.
 */
export interface GivenBindings extends QueryBindings {
    readonly [given]?: never;
}

/** In place of positional data that holds a key the call's options have. */
export interface OptionKeysInData<K> {
    readonly "~surrealdb/option keys in data: give the data as `content` or `bindings`": K;
}

/**
 * Positional data that no key of the call's options can be read from. At run time the facade
 * reads an object given in the data's place as the options when every key it has is an option of
 * the call (for `insert`, `content` among them), and as the data otherwise. So that a call is
 * never read other than as it was written, the data refused here is what could be read either
 * way: an object with any key the options have, and one typed with an index signature, which
 * could hold nothing else. A list is always data. Such data goes as `content` or `bindings`. A
 * call given its type, as `insert<Person>(table, data)`, does not infer `V`: it checks the keys of
 * `T`, and for `query` the keys are not checked (`GivenBindings`).
 */
export type NotOptions<V, Keys extends PropertyKey> = V extends ReadonlyArray<unknown>
    ? unknown
    : typeof given extends keyof V
      ? unknown
      : string extends keyof V
        ? OptionKeysInData<string>
        : [Extract<keyof V, Keys>] extends [never]
          ? unknown
          : OptionKeysInData<Extract<keyof V, Keys>>;

/** The keys of the options of a call: what positional data is read as when it has only these. */
type KeysOf<O> = keyof (O & CallOptions);

/** The records `insert` takes as its own argument: one, or a list. */
export type InsertData<T = unknown> = Values<T> | ReadonlyArray<Values<T>>;

/** An edge's fields, as `relate` takes them as its own argument. */
export type RelateData<T = unknown> = Values<T>;

/** A query's bindings, as `query` takes them as its own argument: 2.2.2's `query(text, bindings)`. */
export type QueryBindings = { readonly [name: string]: unknown };

/**
 * The forms of `query`, as the core's `QueryCall`, each a builder, and 2.2.2's: the bindings as
 * their own argument, and the results' type `R`, which nothing checks.
 *
 * The forms without a decoder come twice: first with the streams of the client's capabilities,
 * then without any. On a client typed as one of several clients, such as a WebSocket client or an
 * HTTP one, the compiler keeps only the forms that are the same on each, so it is the second pair
 * that is called there: the query runs, and its streams are not callable, as the client's own are
 * not.
 */
export interface PromiseQueryCall<In, S> {
    <D extends AnyDecoder>(
        query: In,
        options: QueryFields & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
    ): QueryBuilder<Decoded<D>, CallFailure | SurrealDecodeError, Unanswered>;
    <D extends AnyDecoder>(
        query: In,
        bindings: QueryBindings,
        options: WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
    ): QueryBuilder<Decoded<D>, CallFailure | SurrealDecodeError, Unanswered>;
    <
        R extends ReadonlyArray<unknown> = ReadonlyArray<unknown>,
        const O extends QueryOptions & CallOptions = QueryOptions & CallOptions,
    >(
        query: In,
        options?: WithoutDecoder & Exact<O, QueryOptions>,
    ): QueryBuilder<R, CallFailure, never, S>;
    <
        R extends ReadonlyArray<unknown> = ReadonlyArray<unknown>,
        const V extends object = GivenBindings,
    >(
        query: In,
        bindings: V & NotOptions<V, KeysOf<QueryOptions>> & WithoutDecoder,
        options?: WithoutDecoder & Omit<QueryOptions, "bindings"> & CallOptions,
    ): QueryBuilder<R, CallFailure, never, S>;
    <
        R extends ReadonlyArray<unknown> = ReadonlyArray<unknown>,
        const O extends QueryOptions & CallOptions = QueryOptions & CallOptions,
    >(
        query: In,
        options?: WithoutDecoder & Exact<O, QueryOptions>,
    ): QueryBuilder<R, CallFailure>;
    <
        R extends ReadonlyArray<unknown> = ReadonlyArray<unknown>,
        const V extends object = GivenBindings,
    >(
        query: In,
        bindings: V & NotOptions<V, KeysOf<QueryOptions>> & WithoutDecoder,
        options?: WithoutDecoder & Omit<QueryOptions, "bindings"> & CallOptions,
    ): QueryBuilder<R, CallFailure>;
}

/** The forms of `gql`, as the core's `QueryCall`, and 2.2.2's, as `query`'s. */
export interface PromiseGqlCall<In, S> {
    <D extends AnyDecoder>(
        query: In,
        options: QueryFields & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
    ): SurrealPromise<Decoded<D>, CallFailure | SurrealDecodeError>;
    <D extends AnyDecoder>(
        query: In,
        bindings: QueryBindings,
        options: WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
    ): SurrealPromise<Decoded<D>, CallFailure | SurrealDecodeError>;
    <
        R extends ReadonlyArray<unknown> = ReadonlyArray<unknown>,
        const O extends QueryOptions & CallOptions = QueryOptions & CallOptions,
    >(
        query: In,
        options?: WithoutDecoder & Exact<O, QueryOptions>,
    ): SurrealPromise<R, CallFailure>;
    <
        R extends ReadonlyArray<unknown> = ReadonlyArray<unknown>,
        const V extends object = GivenBindings,
    >(
        query: In,
        bindings: V & NotOptions<V, KeysOf<QueryOptions>> & WithoutDecoder,
        options?: WithoutDecoder & Omit<QueryOptions, "bindings"> & CallOptions,
    ): SurrealPromise<R, CallFailure>;
}

/**
 * `fields` or `value`, not both (N09), as the core's `select` says: the options that name both
 * make `value` `never`.
 */
type OneSelection<O> = O extends { readonly fields: unknown }
    ? O extends { readonly value: unknown }
        ? { readonly value: never }
        : unknown
    : unknown;

/**
 * The options of a form without a decoder, as the core's: what `Options` allows with `signal` and
 * `timeout`, and nothing else. A type with a string index signature is refused, as by the core.
 */
type Exact<O, Options> = Options &
    CallOptions &
    O &
    NoIndexSignature<O> &
    OnlyKeysOf<O, Options & CallOptions>;

/**
 * The forms of a record operation whose options say what it writes, as the core declares them,
 * and 2.2.2's type `T` of its records, from the call or from the target's table: one record for a
 * record's id, and a list for a table or a range.
 */
export interface Write<S, What, Fields, Options, K extends BuilderKind> {
    <D extends AnyDecoder>(
        what: What,
        options: Fields & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
    ): BuilderOf<K, Decoded<D>, CallFailure | SurrealDecodeError>;
    <T = unknown, const O extends Options & CallOptions = Options & CallOptions>(
        what: OneRecord<T>,
        options?: WithoutDecoder & Exact<O, Options>,
    ): BuilderOf<K, Typed<T, RecordResult<T>>, CallFailure>;
    <T = unknown, const O extends Options & CallOptions = Options & CallOptions>(
        what: ManyOf<What, T>,
        options?: WithoutDecoder & Exact<O, Options>,
    ): BuilderOf<K, Typed<T, Array<RecordResult<T>>>, CallFailure>;
    <T = unknown, const O extends Options & CallOptions = Options & CallOptions>(
        what: What,
        options?: WithoutDecoder & Exact<O, Options>,
    ): BuilderOf<K, Typed<T, RecordResult<T> | Array<RecordResult<T>>>, CallFailure>;
}

// ---------------------------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------------------------

/**
 * The application's credentials, as a function: credentials, an access token, or `undefined` for
 * no authentication (2.2.2's `ProvidedAuth`). Each name, password, key and token may be a string.
 * It is asked for the session's first sign-in, again after a reconnect when the session's token is
 * no longer valid, and again `expiryMargin` before its access token expires, 60 seconds by
 * default, so it must be safe to call more than once. A throw or a rejection fails the sign-in
 * with `SurrealAuthResolverError`, which holds what was thrown as its `cause`.
 */
export type CredentialsProvider = () => ProvidedAuthInput | PromiseLike<ProvidedAuthInput>;

/**
 * How a session authenticates: credentials, which it signs in with again whenever it must; an
 * access token, as a string; a credentials provider as a function; or the core's `Auth`.
 */
export type PromiseAuth = CredentialsInput | AccessTokenInput | CredentialsProvider | Auth;

/** The options of a session, with each name a string and `auth` as the facade takes it. */
export interface PromiseSessionOptions
    extends Omit<SessionOptions, "auth" | "namespace" | "database"> {
    readonly namespace?: NameInput<Namespace> | undefined;
    readonly database?: NameInput<Database> | undefined;
    readonly auth?: PromiseAuth | undefined;
}

// ---------------------------------------------------------------------------------------------
// The calls a session and a transaction share
// ---------------------------------------------------------------------------------------------

/**
 * The calls a session and a transaction share, as Promises. `S` is what the client's layer
 * provided beside `Surreal`.
 */
export interface PromiseQueryable<S> {
    /**
     * Runs a typed statement (decision 11). The statement's arguments are a tuple here, so that
     * the options can follow them.
     */
    readonly execute: <
        Args extends ReadonlyArray<unknown>,
        B extends Work<Bindings>,
        O extends Work<unknown>,
        F extends Classifier,
    >(
        statement: Statement<Args, B, O, F> & Within<NeedsOf<B> | NeedsOf<O>, S>,
        args: NoInfer<Args>,
        options?: CallOptions,
    ) => SurrealPromise<ValueOf<O>, ExecuteFailure<B, O, F>>;

    /**
     * Runs SurrealQL that is not a typed statement. The answer holds one entry per statement. A
     * list of texts and queries is run as one request, a batch and not a transaction.
     */
    readonly query: PromiseQueryCall<QueryInput, S>;

    /**
     * Runs an ISO GQL (ISO/IEC 39075) query with the server's GQL engine. Its forms and its answer
     * are `query`'s, but for the list.
     */
    readonly gql: PromiseGqlCall<Query, S>;

    /**
     * Runs SurrealQL and gives what each statement gave, in order: its result, or the server's
     * failure for that statement. A statement that failed does not reject the call.
     */
    readonly queryAnswers: <
        const O extends QueryOptions & CallOptions = QueryOptions & CallOptions,
    >(
        query: Query,
        options?: WithoutDecoder & Exact<O, QueryOptions>,
    ) => SurrealPromise<ReadonlyArray<StatementAnswer>, CallFailure>;

    /** As `queryAnswers`, for an ISO GQL query: 2.2.2's `gql(text).responses()`. */
    readonly gqlAnswers: <const O extends QueryOptions & CallOptions = QueryOptions & CallOptions>(
        query: Query,
        options?: WithoutDecoder & Exact<O, QueryOptions>,
    ) => SurrealPromise<ReadonlyArray<StatementAnswer>, CallFailure>;

    /**
     * As `queryAnswers`, and each statement's answer has what it reported of the graph it walked.
     * SurrealDB 4.0 or later.
     */
    readonly queryTraced: <const O extends TraceOptions & CallOptions = TraceOptions & CallOptions>(
        query: Query,
        options?: WithoutDecoder & Exact<O, TraceOptions>,
    ) => SurrealPromise<ReadonlyArray<TracedAnswer>, CallFailure | SurrealUnsupportedFeatureError>;

    /**
     * Runs SurrealQL of any number of statements and yields every statement's chunks as the
     * server sends them. A statement's failure is a chunk, and the loop goes on.
     */
    readonly queryStream: Gate<
        S,
        Capability.Streaming,
        "streaming",
        <const O extends StreamOptions & CallOptions = StreamOptions & CallOptions>(
            query: Query,
            options?: WithoutDecoder & Exact<O, StreamOptions>,
        ) => SurrealIterable<QueryChunk, CallFailure | SurrealUnsupportedFeatureError>
    >;

    /**
     * Runs SurrealQL of any number of statements and yields each statement once it is final,
     * with all of its rows, as 2.2.2's `statements()`. A statement that fails ends the loop with
     * its error. Leaving the loop early asks the server to stop, where it supports it.
     */
    readonly queryStatements: Gate<
        S,
        Capability.Streaming,
        "streaming",
        <const O extends StreamOptions & CallOptions = StreamOptions & CallOptions>(
            query: Query,
            options?: WithoutDecoder & Exact<O, StreamOptions>,
        ) => SurrealIterable<StatementResult, CallFailure | SurrealUnsupportedFeatureError>
    >;

    /**
     * Runs one statement and yields its rows as the server sends them. Leaving the loop early
     * asks the server to stop, where the server supports it.
     */
    readonly queryRows: Gate<
        S,
        Capability.Streaming,
        "streaming",
        {
            <D extends AnyDecoder>(
                query: Query,
                options: RowStreamFields &
                    WithDecoder<D> &
                    CallOptions &
                    Within<DecoderServices<D>, S>,
            ): SurrealIterable<
                Decoded<D>,
                CallFailure | SurrealUnsupportedFeatureError | SurrealDecodeError
            >;
            <const O extends RowStreamOptions & CallOptions = RowStreamOptions & CallOptions>(
                query: Query,
                options?: WithoutDecoder & Exact<O, RowStreamOptions>,
            ): SurrealIterable<unknown, CallFailure | SurrealUnsupportedFeatureError>;
        }
    >;

    readonly select: {
        <
            D extends AnyDecoder,
            const O extends SelectFields & CallOptions = SelectFields & CallOptions,
        >(
            what: RecordTarget,
            options: SelectFields &
                CallOptions &
                WithDecoder<D> &
                O &
                OneSelection<O> &
                Within<DecoderServices<D>, S>,
        ): SelectBuilder<Decoded<D>, CallFailure | SurrealDecodeError>;
        <T = unknown, const O extends SelectOptions & CallOptions = SelectOptions & CallOptions>(
            what: OneRecord<T>,
            options?: WithoutDecoder & Exact<O, SelectOptions> & OneSelection<O>,
        ): SelectBuilder<Typed<T, RecordResult<T> | undefined>, CallFailure>;
        <T = unknown, const O extends SelectOptions & CallOptions = SelectOptions & CallOptions>(
            what: ManyOf<RecordTarget, T>,
            options?: WithoutDecoder & Exact<O, SelectOptions> & OneSelection<O>,
        ): SelectBuilder<Typed<T, Array<RecordResult<T>>>, CallFailure>;
        <T = unknown, const O extends SelectOptions & CallOptions = SelectOptions & CallOptions>(
            what: RecordTarget,
            options?: WithoutDecoder & Exact<O, SelectOptions> & OneSelection<O>,
        ): SelectBuilder<
            Typed<T, RecordResult<T> | undefined | Array<RecordResult<T>>>,
            CallFailure
        >;
    };
    readonly create: Write<S, CreateTarget, ContentFields, ContentOptions, "create">;
    readonly upsert: Write<S, RecordTarget, UpdateFields, UpdateOptions, "update">;
    readonly update: Write<S, RecordTarget, UpdateFields, UpdateOptions, "update">;
    /**
     * Inserts records into a table: `content` in the options, or, as 2.2.2 took them, the records
     * as their own argument, then the options. Data whose keys are all options of `insert`,
     * `content` among them, is read as the options.
     */
    readonly insert: {
        <D extends AnyDecoder>(
            into: Table,
            options: InsertFields & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
        ): InsertBuilder<Decoded<D>, CallFailure | SurrealDecodeError>;
        <D extends AnyDecoder>(
            into: Table,
            data: InsertData,
            options: InsertClauses & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
        ): InsertBuilder<Decoded<D>, CallFailure | SurrealDecodeError>;
        <T = unknown, const O extends InsertOptions & CallOptions = InsertOptions & CallOptions>(
            into: Table<string, T> | Table,
            options: WithoutDecoder & Exact<O, InsertOptions>,
        ): InsertBuilder<Typed<T, Array<RecordResult<T>>>, CallFailure>;
        <T = unknown, const V extends InsertData<T> = InsertData<T>>(
            into: Table<string, T> | Table,
            data: V & NotOptions<V, KeysOf<InsertOptions>> & WithoutDecoder,
            options?: WithoutDecoder & InsertClauses & CallOptions,
        ): InsertBuilder<Typed<T, Array<RecordResult<T>>>, CallFailure>;
    };
    readonly delete: Write<S, RecordTarget, DeleteFields, DeleteOptions, "write">;
    /**
     * Relates records with an edge: its fields as `content` in the options, or, as 2.2.2 took
     * them, as their own argument, then the options. Data whose keys are all options of `relate`
     * is read as the options. `T` is 2.2.2's type of the edge, which nothing checks.
     */
    readonly relate: {
        <D extends AnyDecoder>(
            from: RecordId,
            edge: Target,
            to: RecordId,
            options: RelateFields & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
        ): WriteBuilder<Decoded<D>, CallFailure | SurrealDecodeError>;
        /** The list form: an edge from each of `from` to each of `to`, in a table. */
        <D extends AnyDecoder>(
            from: RecordId | ReadonlyArray<RecordId>,
            edge: Table,
            to: RecordId | ReadonlyArray<RecordId>,
            options: RelateFields & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
        ): WriteBuilder<Decoded<D>, CallFailure | SurrealDecodeError>;
        <D extends AnyDecoder>(
            from: RecordId,
            edge: Target,
            to: RecordId,
            data: RelateData,
            options: WriteClauses & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
        ): WriteBuilder<Decoded<D>, CallFailure | SurrealDecodeError>;
        <D extends AnyDecoder>(
            from: RecordId | ReadonlyArray<RecordId>,
            edge: Table,
            to: RecordId | ReadonlyArray<RecordId>,
            data: RelateData,
            options: WriteClauses & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
        ): WriteBuilder<Decoded<D>, CallFailure | SurrealDecodeError>;
        <T = unknown, const O extends RelateOptions & CallOptions = RelateOptions & CallOptions>(
            from: RecordId,
            edge: Target,
            to: RecordId,
            options?: WithoutDecoder & Exact<O, RelateOptions>,
        ): WriteBuilder<T, CallFailure>;
        <T = unknown, const O extends RelateOptions & CallOptions = RelateOptions & CallOptions>(
            from: RecordId | ReadonlyArray<RecordId>,
            edge: Table,
            to: RecordId | ReadonlyArray<RecordId>,
            options?: WithoutDecoder & Exact<O, RelateOptions>,
        ): WriteBuilder<Typed<T, Array<T>>, CallFailure>;
        <T = unknown, const V extends RelateData<T> = RelateData<T>>(
            from: RecordId,
            edge: Target,
            to: RecordId,
            data: V & NotOptions<V, KeysOf<RelateOptions>> & WithoutDecoder,
            options?: WithoutDecoder & WriteClauses & CallOptions,
        ): WriteBuilder<T, CallFailure>;
        <T = unknown, const V extends RelateData<T> = RelateData<T>>(
            from: RecordId | ReadonlyArray<RecordId>,
            edge: Table,
            to: RecordId | ReadonlyArray<RecordId>,
            data: V & NotOptions<V, KeysOf<RelateOptions>> & WithoutDecoder,
            options?: WithoutDecoder & WriteClauses & CallOptions,
        ): WriteBuilder<Typed<T, Array<T>>, CallFailure>;
    };
    /** The record of the record user the session is signed in as, `$auth`. */
    readonly auth: {
        <D extends AnyDecoder>(
            options: WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
        ): SurrealPromise<Decoded<D>, CallFailure | SurrealDecodeError>;
        <T = unknown, const O extends Plain = Plain>(
            options?: WithoutDecoder & Form<O, Plain>,
        ): SurrealPromise<Typed<T, RecordResult<T> | undefined>, CallFailure>;
    };
    /** The custom API endpoints the database defines, as the core's `api`. Sends nothing. */
    readonly api: <TPaths = DefaultPaths>(options?: ApiOptions) => PromiseApi<TPaths, S>;
}

// ---------------------------------------------------------------------------------------------
// Live queries
// ---------------------------------------------------------------------------------------------

/**
 * A registered live query. A loop over it yields its events; when the loop ends, however it ends,
 * the query is killed. So is it when `kill` is called, when the `signal` given to `live` is
 * aborted, when it is disposed with `await using`, and when its session or client closes.
 */
export interface LiveSubscription<A, E = never>
    extends SurrealIterable<LiveEvent<A>, SurrealLiveClosedError | E>,
        AsyncDisposable {
    /** The server's id for the query now. It changes when the query is registered again. */
    readonly id: (options?: CallOptions) => SurrealPromise<LiveQueryId, never>;
    /** The id now, and each id it takes after a restart. */
    readonly ids: (options?: CallOptions) => SurrealIterable<LiveQueryId, never>;
    /** Kills the query. A loop over it ends. Calling it again does nothing. */
    readonly kill: () => Promise<void>;
}

type LiveForms<S, Fields, Options, Id> = {
    <D extends AnyDecoder>(
        what: Id,
        options: Fields & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
    ): SurrealPromise<LiveSubscription<Decoded<D>, SurrealDecodeError>, CallFailure>;
    <T = unknown, const O extends Options & CallOptions = Options & CallOptions>(
        what: Id,
        options?: WithoutDecoder & Exact<O, Options> & BufferKeysOf<O>,
    ): SurrealPromise<LiveSubscription<T>, CallFailure>;
};

// ---------------------------------------------------------------------------------------------
// Sessions and the client
// ---------------------------------------------------------------------------------------------

/** A session, as Promises. */
export interface PromiseSession<S> extends PromiseQueryable<S> {
    /** Calls a native function on this session. */
    readonly run: {
        <D extends AnyDecoder>(
            name: string,
            args: ReadonlyArray<unknown>,
            options: WithDecoder<D> &
                CallOptions &
                Within<DecoderServices<D>, S> & { readonly functionVersion?: never },
        ): RunBuilder<Decoded<D>, CallFailure | SurrealDecodeError>;
        <D extends AnyDecoder>(
            name: string,
            args: ReadonlyArray<unknown>,
            options: RunFields & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
        ): RunBuilder<
            Decoded<D>,
            CallFailure | SurrealDecodeError | SurrealUnsupportedFeatureError
        >;
        <T = unknown, const O extends RunOptions & CallOptions = RunOptions & CallOptions>(
            name: string,
            args?: ReadonlyArray<unknown>,
            options?: WithoutDecoder & Exact<O, RunOptions> & { readonly functionVersion?: never },
        ): RunBuilder<T, CallFailure>;
        <T = unknown, const O extends RunOptions & CallOptions = RunOptions & CallOptions>(
            name: string,
            args: ReadonlyArray<unknown> | undefined,
            options?: WithoutDecoder & Exact<O, RunOptions>,
        ): RunBuilder<T, CallFailure | SurrealUnsupportedFeatureError>;
    };
    /**
     * Runs an Effect program on this session, with the client's services. It may need `Surreal`
     * and what the layer provided, and nothing else. Its `Surreal` is this session: each call it
     * makes goes to this session, and what only the connection has is the connection's. It runs
     * as the facade's own calls do: `signal`, `timeout` and `requestTimeout` bound it, it rejects
     * with the instance it failed with, and after `close` it rejects at once.
     */
    readonly runEffect: <A, E, R extends S | Surreal>(
        program: Effect.Effect<A, E, R>,
        options?: CallOptions,
    ) => SurrealPromise<A, E>;
    /** The session on the server: `undefined` for the connection's own session. */
    readonly id: SessionId | undefined;
    /** The namespace the session has selected, as the server answered it. */
    readonly namespace: (options?: CallOptions) => SurrealPromise<Namespace | undefined, never>;
    /** The database the session has selected, as the server answered it. */
    readonly database: (options?: CallOptions) => SurrealPromise<Database | undefined, never>;
    /** The variables the session has set, as a copy: changing it changes nothing. */
    readonly variables: (
        options?: CallOptions,
    ) => SurrealPromise<Readonly<Record<string, unknown>>, never>;
    /** The access token the session is authenticated with, if any. It does not print. */
    readonly accessToken: (options?: CallOptions) => SurrealPromise<AccessToken | undefined, never>;
    /**
     * As the core's `api` of a session: with `endpoint: true`, each call goes to the server's
     * `/api` endpoint, which the layer must provide (`Capability.Endpoints`).
     */
    readonly api: {
        <TPaths = DefaultPaths>(
            options: ApiEndpointOptions,
        ): Gate<S, Capability.Endpoints, "endpoints", PromiseApi<TPaths, S, ApiEndpointFailure>>;
        <TPaths = DefaultPaths>(
            options?: ApiOptions & { readonly endpoint?: false },
        ): PromiseApi<TPaths, S>;
    };
    /** The tokens the session is authenticated with now (2.2.2's `auth` event, ruling 4). */
    readonly tokens: (options?: CallOptions) => SurrealPromise<Tokens | undefined, never>;
    /** The same now, and each time the transport holds others. */
    readonly tokensChanges: (options?: CallOptions) => SurrealIterable<Tokens | undefined, never>;
    /** The namespace and database the session has selected now (2.2.2's `using` event). */
    readonly using: (options?: CallOptions) => SurrealPromise<Using, never>;
    /** The same now, and each time they change. */
    readonly usingChanges: (options?: CallOptions) => SurrealIterable<Using, never>;
    /** True once the session was detached: its calls are refused from then on. */
    readonly closed: (options?: CallOptions) => SurrealPromise<boolean, never>;
    readonly use: (target: UsingInput, options?: CallOptions) => SurrealPromise<void, CallFailure>;
    readonly set: (
        name: string,
        value: unknown,
        options?: CallOptions,
    ) => SurrealPromise<void, CallFailure>;
    readonly unset: (name: string, options?: CallOptions) => SurrealPromise<void, CallFailure>;
    readonly signin: (
        credentials: CredentialsInput,
        options?: CallOptions,
    ) => SurrealPromise<Tokens, SignInFailure>;
    readonly signup: (
        credentials: CredentialsInput,
        options?: CallOptions,
    ) => SurrealPromise<Tokens, SignInFailure>;
    readonly authenticate: (
        token: AccessTokenInput,
        options?: CallOptions,
    ) => SurrealPromise<void, SignInFailure>;
    /** Exchanges a refresh token for new tokens: 2.2.2's `authenticate(tokens)`. SurrealDB 3.0 or later. */
    readonly refresh: (
        tokens: RefreshableTokensInput,
        options?: CallOptions,
    ) => SurrealPromise<Tokens, SignInFailure | SurrealUnsupportedFeatureError>;
    readonly invalidate: (options?: CallOptions) => SurrealPromise<void, CallFailure>;
    /** Clears the session on the server: its namespace and database, variables and authentication. */
    readonly reset: (options?: CallOptions) => SurrealPromise<void, CallFailure>;
    /** Revokes a refresh token, the session's own when no tokens are given. SurrealDB 3.0 or later. */
    readonly revoke: (
        tokens?: TokensInput,
        options?: CallOptions,
    ) => SurrealPromise<void, CallFailure | SurrealUnsupportedFeatureError>;
    /** Runs PostgreSQL text on this session. SurrealDB 4.0 or later. */
    readonly pgsql: (
        statements: SqlStatements,
        options?: SqlOptions & CallOptions,
    ) => SurrealPromise<SqlResult, CallFailure | SurrealUnsupportedFeatureError>;
    /** Runs MySQL text on this session. See `pgsql`. */
    readonly mysql: PromiseSession<S>["pgsql"];
    /**
     * A new session on the same connection with this one's namespace, database, variables and
     * authentication, as they are now. Closing it, or the client, detaches it.
     */
    readonly fork: Gate<
        S,
        Capability.Sessions,
        "sessions",
        (options?: CallOptions) => SurrealPromise<PromiseSessionHandle<S>, SessionFailure>
    >;

    /** Several queries as one request, wrapped in BEGIN and COMMIT. Works over HTTP. */
    readonly transaction: (
        queries: ReadonlyArray<Query>,
        options?: PromiseTransactionOptions & CallOptions,
    ) => SurrealPromise<ReadonlyArray<unknown>, CallFailure>;

    /**
     * An interactive transaction. Commits when the Promise of `body` resolves, and cancels when it
     * rejects or the call is aborted. The Promise of the call rejects with what the body rejected
     * with, the same value, or with the transaction's own failure.
     *
     * The `signal` given to `body` is aborted when the transaction is abandoned, so that the body
     * can stop. A call it makes on `tx` after the transaction ended fails with
     * `SurrealUsageError` (decision 33). With `retryConflicts` the body runs again in a new
     * transaction: only set it for a body that is safe to run twice (decision 37).
     */
    readonly withTransaction: Gate<
        S,
        Capability.Transactions,
        "transactions",
        <A>(
            body: (tx: PromiseQueryable<S>, signal: AbortSignal) => PromiseLike<A>,
            options?: PromiseTransactionOptions & CallOptions,
        ) => SurrealPromise<A, TransactionFailure>
    >;

    /** Registers a live query on a table or a record. */
    readonly live: Gate<S, Capability.Live, "live", LiveForms<S, LiveFields, LiveOptions, Target>>;
    /** Attaches to a live query that already exists on the server. It is never restarted. */
    readonly liveOf: Gate<
        S,
        Capability.Live,
        "live",
        LiveForms<S, LiveOfFields, LiveOfOptions, LiveQueryIdInput>
    >;
}

/** A second session on the client's connection. Closing it detaches it. */
export interface PromiseSessionHandle<S> extends PromiseSession<S>, AsyncDisposable {
    /** Detaches the session, and ends its live queries and streams. Calling it again does nothing. */
    readonly close: () => Promise<void>;
}

/**
 * The client, as Promises, over one `ManagedRuntime`. `S` is what its layer provided beside
 * `Surreal`: the capabilities of its transport.
 */
export interface PromiseClient<S> extends PromiseSession<S>, AsyncDisposable {
    /** A second session on the same connection. Closing it, or the client, detaches it. */
    readonly newSession: Gate<
        S,
        Capability.Sessions,
        "sessions",
        (
            options?: PromiseSessionOptions & CallOptions,
        ) => SurrealPromise<PromiseSessionHandle<S>, SessionFailure>
    >;
    /** The connection's state now. */
    readonly status: (options?: CallOptions) => SurrealPromise<ConnectionStatus, never>;
    /** The connection's state now, and each state it takes after. */
    readonly statusChanges: (options?: CallOptions) => SurrealIterable<ConnectionStatus, never>;
    /** What the last restore of each session did after a reconnect, latest first. */
    readonly restored: (
        options?: CallOptions,
    ) => SurrealPromise<ReadonlyArray<Transport.Restored>, never>;
    /** The same now, and each time a restore changes it. */
    readonly restoredChanges: (
        options?: CallOptions,
    ) => SurrealIterable<ReadonlyArray<Transport.Restored>, never>;
    /** The last failure of an attempt to connect, 2.2.2's `error` event (ruling 4). */
    readonly failure: (
        options?: CallOptions,
    ) => SurrealPromise<Transport.ReadyFailure | undefined, never>;
    /** The same now, and each time an attempt fails. */
    readonly failureChanges: (
        options?: CallOptions,
    ) => SurrealIterable<Transport.ReadyFailure | undefined, never>;
    /** The last renewal before expiry that failed, 2.2.2's `error` event for it (ruling 4). */
    readonly renewal: (options?: CallOptions) => SurrealPromise<RenewalFailure | undefined, never>;
    /** The same, then each renewal that failed after. */
    readonly renewalChanges: (
        options?: CallOptions,
    ) => SurrealIterable<RenewalFailure | undefined, never>;
    readonly version: (options?: CallOptions) => SurrealPromise<string, CallFailure>;
    readonly health: (options?: CallOptions) => SurrealPromise<void, CallFailure>;
    /**
     * Runs SurrealQL as an import on the connection's own session. It rejects with
     * `SurrealImportError` naming the statements that failed, from SurrealDB 3.1.
     */
    readonly import: Gate<
        S,
        Capability.Transfer,
        "transfer",
        (
            input: ImportInput,
            options?: ImportOptions & CallOptions,
        ) => SurrealPromise<void, ImportFailure>
    >;
    /** The database as SurrealQL text, with what the options ask for. */
    readonly export: Gate<
        S,
        Capability.Transfer,
        "transfer",
        (options?: ExportOptions & CallOptions) => SurrealPromise<string, ExportFailure>
    >;
    /** The database as SurrealQL, its bytes as the server sends them, for `for await`. */
    readonly exportStream: Gate<
        S,
        Capability.Transfer,
        "transfer",
        (options?: SqlExportOptions & CallOptions) => SurrealIterable<Uint8Array, ExportFailure>
    >;
    /** A SurrealML model's bytes, as the server sends them.
     * @deprecated SurrealDB 4.0 removed SurrealML. This endpoint is for compatible older servers.
     */
    readonly exportModelStream: Gate<
        S,
        Capability.Endpoints,
        "endpoints",
        (options: MlExportOptions & CallOptions) => SurrealIterable<Uint8Array, ModelExportFailure>
    >;
    /** A SurrealML model's bytes.
     * @deprecated SurrealDB 4.0 removed SurrealML. This endpoint is for compatible older servers.
     */
    readonly exportModel: Gate<
        S,
        Capability.Endpoints,
        "endpoints",
        (
            options: ModelExportOptions & CallOptions,
        ) => SurrealPromise<Uint8Array, ModelExportFailure>
    >;
    /** Whether this server's version can do `feature`, by the gates of 2.2.2. */
    readonly supports: (feature: ServerFeature) => boolean;
    /**
     * How the start of the connection's own session ended. Starting `connected` it resolves at
     * once; starting `background` it waits for the start and rejects as the layer would have.
     */
    readonly startup: (options?: CallOptions) => SurrealPromise<void, StartupFailure>;
    /**
     * Closes the client, and never rejects. Calls made from now on reject at once with
     * `SurrealConnectionUnavailableError`. Then the client's scope closes: the connection settles
     * each call in flight with its own error (decision 22), and every session, stream and live
     * query ends. Then it waits for those calls to settle, for as long as `signal` and `timeout`
     * allow, and disposes the runtime, which interrupts any call still waiting. Calling it again
     * gives the same Promise.
     */
    readonly close: (options?: CallOptions) => Promise<void>;
}

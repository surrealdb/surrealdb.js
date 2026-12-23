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
    QueryInput,
    QueryOptions,
    RecordId,
    RecordIdRange,
    RecordIdValue,
    RecordTarget,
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
import type * as StandardSchema from "effect/StandardSchema";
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
// The options that stand for 2.2.2's chain methods (decision 9)
// ---------------------------------------------------------------------------------------------

/**
 * A condition as the facade's option `where` takes it: a query made with `surql` or `expr`, or an
 * expression, which the call writes when it is made, as 2.2.2's `where` took it. `null` and
 * `false` are no condition, as `undefined` is.
 */
export type Condition = BoundQuery | ExprLike;

/** The options `O`, whose `where`, where they have one, takes a `Condition`. */
export type Conditioned<O> = O extends unknown
    ? "where" extends keyof O
        ? Omit<O, "where"> & { readonly where?: Condition | undefined }
        : O
    : never;

/** What the options `O` may give as `where` that is neither a query nor nothing. */
type ExpressionIn<O> = O extends unknown
    ? "where" extends keyof O
        ? Exclude<O["where" & keyof O], BoundQuery | undefined | null | false>
        : never
    : never;

/**
 * `SurrealExpressionError` when the options `O` give `where` an expression, which may fail to be
 * written, and nothing otherwise.
 */
export type ExpressionFailure<O> = [ExpressionIn<O>] extends [never]
    ? never
    : SurrealExpressionError;

/**
 * With a type `T`, from the call or its target's table, the record's data in the options is
 * checked against its fields, as 2.2.2's `content`, `merge` and `replace` checked it: the fields
 * of `T`, each of its type, and any others. Without one, it is any object.
 */
type DataOf<T> = unknown extends T
    ? unknown
    : {
          readonly content?: Values<T> | undefined;
          readonly merge?: Values<T> | undefined;
          readonly replace?: Values<T> | undefined;
      };

/** `run`'s check of its arguments, as 2.2.2's `args(schema)` checked them. */
export interface RunEncoder {
    /**
     * A Standard Schema (Zod, Valibot, ArkType and others) of the list of arguments, which checks
     * them before anything is sent; what it gives is what is sent. Arguments it refuses fail the
     * call with `SurrealEncodeError` at the path `args`, and nothing is sent. The core is not
     * given it.
     */
    readonly encoder?: StandardSchema.StandardSchemaV1<unknown, ReadonlyArray<unknown>> | undefined;
}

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

/** `X`, when it is a type, and `never` for `unknown`, the type of a table that carries none. */
type Known<X> = unknown extends X ? never : X;

/** The type a target's table carries, and `never` for a target whose table carries none. */
type CarriedType<W> = W extends Table<string, infer X>
    ? Known<X>
    : W extends RecordId<string, RecordIdValue, infer X>
      ? Known<X>
      : W extends RecordIdRange<string, RecordIdValue, infer X>
        ? Known<X>
        : never;

/**
 * The type a call's data is checked against: `T` when the call gives one, and otherwise the type
 * the target's table carries, or `unknown` for a table that carries none.
 */
type DataType<T, W> = unknown extends T
    ? [CarriedType<W>] extends [never]
        ? unknown
        : CarriedType<W>
    : T;

/**
 * A record's fields as 2.2.2 took them: any object without a type, and with one, the fields of
 * `T`, each of its type, and any others, such as an `id` that `T` does not name. A value of an
 * interface type `T` fits, which an index signature alone would refuse.
 */
export type Values<T> = unknown extends T
    ? object | { readonly [field: string]: unknown }
    : Partial<T> | (Partial<T> & { readonly [field: string]: unknown });

/** A record that names its own id, and so the table `insert` without a table puts it in. */
export interface OwnId {
    readonly id: RecordId | StringRecordId;
}

/**
 * The records `insert` takes after its table: one, or a list. The data is always the records,
 * whatever keys it has; options come after it.
 */
export type InsertData<T = unknown> = Values<T> | ReadonlyArray<Values<T>>;

/** The records `insert` takes without a table: each names its own id, and its table with it. */
export type InsertRecords<T = unknown> = (Values<T> & OwnId) | ReadonlyArray<Values<T> & OwnId>;

/** An edge's fields, as `relate` takes them after its three targets. */
export type RelateData<T = unknown> = Values<T>;

/**
 * A query's bindings, as `query` takes them after its text: 2.2.2's `query(text, bindings)`. They
 * are always the bindings, whatever their names; options come after them.
 */
export type QueryBindings = { readonly [name: string]: unknown };

/**
 * The forms of `query` and of `gql`, 2.2.2's: the text, its bindings, then the options, and the
 * results' type `R`, which nothing checks. A decoder is an option, after bindings that may be
 * `undefined`.
 */
export interface PromiseQueryCall<In, S> {
    <D extends AnyDecoder>(
        query: In,
        bindings: QueryBindings | undefined,
        options: WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
    ): SurrealPromise<Decoded<D>, CallFailure | SurrealDecodeError>;
    <R extends ReadonlyArray<unknown> = ReadonlyArray<unknown>>(
        query: In,
        bindings?: QueryBindings,
        options?: WithoutDecoder & CallOptions,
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
 * record's id, and a list for a table or a range. Given `T`, the options' `content`, `merge` and
 * `replace` are checked against its fields. `Fields` and `Options` are what the facade takes,
 * whose `where` may also be an expression (`Conditioned`), and `Plain` the core's own options.
 * Its failures name `SurrealExpressionError` when its options may give `where` an expression. A
 * call given `T` infers no type for its options: the forms after the first that take a `T` are
 * those of a call whose `where` is an expression. Every form checks the data against the type of
 * the call or of the target's table, so data that does not fit is refused by each.
 */
export interface Write<S, What, Fields, Options, Plain extends Options = Options> {
    <D extends AnyDecoder, const O extends object = object>(
        what: What,
        options: O &
            Fields &
            WithDecoder<D> &
            CallOptions &
            Within<DecoderServices<D>, S> &
            OnlyKeysOf<O, Fields & WithDecoder<D> & CallOptions>,
    ): SurrealPromise<Decoded<D>, CallFailure | SurrealDecodeError | ExpressionFailure<O>>;
    <T = unknown, const O extends Options & CallOptions = Plain & CallOptions>(
        what: OneRecord<T>,
        options?: DataOf<NoInfer<T>> & WithoutDecoder & Exact<O, Options>,
    ): SurrealPromise<Typed<T, RecordResult<T>>, CallFailure | ExpressionFailure<O>>;
    <T = unknown, const O extends Options & CallOptions = Plain & CallOptions>(
        what: ManyOf<What, T>,
        options?: DataOf<NoInfer<T>> & WithoutDecoder & Exact<O, Options>,
    ): SurrealPromise<Typed<T, Array<RecordResult<T>>>, CallFailure | ExpressionFailure<O>>;
    <
        T = unknown,
        const O extends Options & CallOptions = Plain & CallOptions,
        W extends What = What,
    >(
        what: W,
        options?: DataOf<NoInfer<DataType<T, W>>> & WithoutDecoder & Exact<O, Options>,
    ): SurrealPromise<
        Typed<T, RecordResult<T> | Array<RecordResult<T>>>,
        CallFailure | ExpressionFailure<O>
    >;
    <T = unknown, const O extends Options & CallOptions = Options & CallOptions>(
        what: OneRecord<T>,
        options?: DataOf<NoInfer<T>> & WithoutDecoder & Exact<O, Options>,
    ): SurrealPromise<Typed<T, RecordResult<T>>, CallFailure | ExpressionFailure<O>>;
    <T = unknown, const O extends Options & CallOptions = Options & CallOptions>(
        what: ManyOf<What, T>,
        options?: DataOf<NoInfer<T>> & WithoutDecoder & Exact<O, Options>,
    ): SurrealPromise<Typed<T, Array<RecordResult<T>>>, CallFailure | ExpressionFailure<O>>;
    <
        T = unknown,
        const O extends Options & CallOptions = Options & CallOptions,
        W extends What = What,
    >(
        what: W,
        options?: DataOf<NoInfer<DataType<T, W>>> & WithoutDecoder & Exact<O, Options>,
    ): SurrealPromise<
        Typed<T, RecordResult<T> | Array<RecordResult<T>>>,
        CallFailure | ExpressionFailure<O>
    >;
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
    readonly gql: PromiseQueryCall<Query, S>;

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
     * Runs one statement and yields its rows as the server sends them, as 2.2.2's `rows()`.
     * Leaving the loop early asks the server to stop, where the server supports it. `T` is
     * 2.2.2's type of the rows, which nothing checks; a decoder checks them.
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
            <
                T = unknown,
                const O extends RowStreamOptions & CallOptions = RowStreamOptions & CallOptions,
            >(
                query: Query,
                options?: WithoutDecoder & Exact<O, RowStreamOptions>,
            ): SurrealIterable<T, CallFailure | SurrealUnsupportedFeatureError>;
        }
    >;

    readonly select: {
        <D extends AnyDecoder, const O extends object = object>(
            what: RecordTarget,
            options: Conditioned<SelectFields> &
                CallOptions &
                WithDecoder<D> &
                O &
                OneSelection<O> &
                Within<DecoderServices<D>, S>,
        ): SurrealPromise<Decoded<D>, CallFailure | SurrealDecodeError | ExpressionFailure<O>>;
        <
            T = unknown,
            const O extends Conditioned<SelectOptions> & CallOptions = SelectOptions & CallOptions,
        >(
            what: OneRecord<T>,
            options?: WithoutDecoder & Exact<O, Conditioned<SelectOptions>> & OneSelection<O>,
        ): SurrealPromise<
            Typed<T, RecordResult<T> | undefined>,
            CallFailure | ExpressionFailure<O>
        >;
        <
            T = unknown,
            const O extends Conditioned<SelectOptions> & CallOptions = SelectOptions & CallOptions,
        >(
            what: ManyOf<RecordTarget, T>,
            options?: WithoutDecoder & Exact<O, Conditioned<SelectOptions>> & OneSelection<O>,
        ): SurrealPromise<Typed<T, Array<RecordResult<T>>>, CallFailure | ExpressionFailure<O>>;
        <
            T = unknown,
            const O extends Conditioned<SelectOptions> & CallOptions = SelectOptions & CallOptions,
        >(
            what: RecordTarget,
            options?: WithoutDecoder & Exact<O, Conditioned<SelectOptions>> & OneSelection<O>,
        ): SurrealPromise<
            Typed<T, RecordResult<T> | undefined | Array<RecordResult<T>>>,
            CallFailure | ExpressionFailure<O>
        >;
        <
            T = unknown,
            const O extends Conditioned<SelectOptions> & CallOptions = Conditioned<SelectOptions> &
                CallOptions,
        >(
            what: OneRecord<T>,
            options?: WithoutDecoder & Exact<O, Conditioned<SelectOptions>> & OneSelection<O>,
        ): SurrealPromise<
            Typed<T, RecordResult<T> | undefined>,
            CallFailure | ExpressionFailure<O>
        >;
        <
            T = unknown,
            const O extends Conditioned<SelectOptions> & CallOptions = Conditioned<SelectOptions> &
                CallOptions,
        >(
            what: ManyOf<RecordTarget, T>,
            options?: WithoutDecoder & Exact<O, Conditioned<SelectOptions>> & OneSelection<O>,
        ): SurrealPromise<Typed<T, Array<RecordResult<T>>>, CallFailure | ExpressionFailure<O>>;
        <
            T = unknown,
            const O extends Conditioned<SelectOptions> & CallOptions = Conditioned<SelectOptions> &
                CallOptions,
        >(
            what: RecordTarget,
            options?: WithoutDecoder & Exact<O, Conditioned<SelectOptions>> & OneSelection<O>,
        ): SurrealPromise<
            Typed<T, RecordResult<T> | undefined | Array<RecordResult<T>>>,
            CallFailure | ExpressionFailure<O>
        >;
    };
    readonly create: Write<S, CreateTarget, ContentFields, ContentOptions>;
    readonly upsert: Write<
        S,
        RecordTarget,
        Conditioned<UpdateFields>,
        Conditioned<UpdateOptions>,
        UpdateOptions
    >;
    readonly update: Write<
        S,
        RecordTarget,
        Conditioned<UpdateFields>,
        Conditioned<UpdateOptions>,
        UpdateOptions
    >;
    /**
     * Inserts records, as 2.2.2 did: into a table, `insert(table, data)`, or each into the table
     * its id names, `insert(data)`. The data is always the records, whatever keys it has, and the
     * options come after it. `T` is 2.2.2's type of the records, which nothing checks in the
     * answer: the data is checked against its fields.
     */
    readonly insert: {
        <D extends AnyDecoder>(
            into: Table,
            data: InsertData,
            options: InsertClauses & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
        ): SurrealPromise<Decoded<D>, CallFailure | SurrealDecodeError>;
        <T = unknown>(
            into: Table<string, T> | Table,
            data: NoInfer<InsertData<T>>,
            options?: WithoutDecoder & InsertClauses & CallOptions,
        ): SurrealPromise<Typed<T, Array<RecordResult<T>>>, CallFailure>;
    } & {
        <D extends AnyDecoder>(
            data: InsertRecords,
            options: InsertClauses & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
        ): SurrealPromise<Decoded<D>, CallFailure | SurrealDecodeError>;
        <T = unknown>(
            data: NoInfer<InsertRecords<T>>,
            options?: WithoutDecoder & InsertClauses & CallOptions,
        ): SurrealPromise<Typed<T, Array<RecordResult<T>>>, CallFailure>;
    };
    readonly delete: Write<S, RecordTarget, DeleteFields, DeleteOptions>;
    /**
     * Relates records with an edge, as 2.2.2 did: `relate(from, edge, to, data)`, the edge's
     * fields always the data, whatever keys they have, and the options after them. `T` is 2.2.2's
     * type of the edge, which nothing checks in the answer: the data is checked against its
     * fields.
     */
    readonly relate: {
        <D extends AnyDecoder>(
            from: RecordId,
            edge: Target,
            to: RecordId,
            data: RelateData | undefined,
            options: WriteClauses & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
        ): SurrealPromise<Decoded<D>, CallFailure | SurrealDecodeError>;
        /** The list form: an edge from each of `from` to each of `to`, in a table. */
        <D extends AnyDecoder>(
            from: RecordId | ReadonlyArray<RecordId>,
            edge: Table,
            to: RecordId | ReadonlyArray<RecordId>,
            data: RelateData | undefined,
            options: WriteClauses & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
        ): SurrealPromise<Decoded<D>, CallFailure | SurrealDecodeError>;
        <T = unknown>(
            from: RecordId,
            edge: Target,
            to: RecordId,
            data?: NoInfer<RelateData<T>>,
            options?: WithoutDecoder & WriteClauses & CallOptions,
        ): SurrealPromise<T, CallFailure>;
        <T = unknown>(
            from: RecordId | ReadonlyArray<RecordId>,
            edge: Table,
            to: RecordId | ReadonlyArray<RecordId>,
            data?: NoInfer<RelateData<T>>,
            options?: WithoutDecoder & WriteClauses & CallOptions,
        ): SurrealPromise<Typed<T, Array<T>>, CallFailure>;
    };
    /**
     * Calls a function by its name with its arguments. A session sends the server's own `run`; a
     * transaction sends the call as one SurrealQL statement, which runs inside it. A model or a
     * silo function takes its version as the option `functionVersion` or, as 2.2.2 took it, as the
     * argument after the name. `T` is 2.2.2's type of the answer, which nothing checks; the option
     * `decoder` checks it, as 2.2.2's `returns` did, and the option `encoder` checks the
     * arguments, as 2.2.2's `args` did.
     */
    readonly run: {
        <D extends AnyDecoder>(
            name: string,
            args: ReadonlyArray<unknown>,
            options: WithDecoder<D> &
                RunEncoder &
                CallOptions &
                Within<DecoderServices<D>, S> & { readonly functionVersion?: never },
        ): SurrealPromise<Decoded<D>, CallFailure | SurrealDecodeError>;
        <D extends AnyDecoder>(
            name: string,
            args: ReadonlyArray<unknown>,
            options: RunFields &
                RunEncoder &
                WithDecoder<D> &
                CallOptions &
                Within<DecoderServices<D>, S>,
        ): SurrealPromise<
            Decoded<D>,
            CallFailure | SurrealDecodeError | SurrealUnsupportedFeatureError
        >;
        <
            T = unknown,
            const O extends RunOptions & RunEncoder & CallOptions = RunOptions &
                RunEncoder &
                CallOptions,
        >(
            name: string,
            args?: ReadonlyArray<unknown>,
            options?: WithoutDecoder &
                Exact<O, RunOptions & RunEncoder> & { readonly functionVersion?: never },
        ): SurrealPromise<T, CallFailure>;
        <
            T = unknown,
            const O extends RunOptions & RunEncoder & CallOptions = RunOptions &
                RunEncoder &
                CallOptions,
        >(
            name: string,
            args: ReadonlyArray<unknown> | undefined,
            options?: WithoutDecoder & Exact<O, RunOptions & RunEncoder>,
        ): SurrealPromise<T, CallFailure | SurrealUnsupportedFeatureError>;
    } & {
        /** 2.2.2's `run(name, version, args)`: the version is the option `functionVersion`. */
        <D extends AnyDecoder>(
            name: string,
            version: string,
            args: ReadonlyArray<unknown>,
            options: WithDecoder<D> & RunEncoder & CallOptions & Within<DecoderServices<D>, S>,
        ): SurrealPromise<
            Decoded<D>,
            CallFailure | SurrealDecodeError | SurrealUnsupportedFeatureError
        >;
        <T = unknown>(
            name: string,
            version: string,
            args?: ReadonlyArray<unknown>,
            options?: WithoutDecoder & RunEncoder & CallOptions,
        ): SurrealPromise<T, CallFailure | SurrealUnsupportedFeatureError>;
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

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
import type * as Effect from "effect/Effect";
import type {
    AccessToken,
    AnyDecoder,
    Auth,
    BatchOptions,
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
    Credentials,
    Database,
    Decoded,
    DecoderServices,
    DeleteFields,
    DeleteOptions,
    ExecuteFailure,
    InsertFields,
    InsertOptions,
    LiveEvent,
    LiveFields,
    LiveOfFields,
    LiveOfOptions,
    LiveOptions,
    LiveQueryId,
    Namespace,
    NeedsOf,
    NoIndexSignature,
    OnlyKeysOf,
    QueryChunk,
    QueryFields,
    QueryOptions,
    RecordId,
    RecordTarget,
    RelateFields,
    RelateOptions,
    RowStreamFields,
    RowStreamOptions,
    SelectFields,
    SelectOptions,
    ServerFeature,
    SessionFailure,
    SessionId,
    SessionOptions,
    SignInFailure,
    SqlOptions,
    SqlResult,
    SqlStatements,
    StartupFailure,
    Statement,
    StatementAnswer,
    Surreal,
    SurrealDecodeError,
    SurrealLiveClosedError,
    SurrealUnsupportedFeatureError,
    Table,
    Tokens,
    TracedAnswer,
    TraceOptions,
    TransactionFailure,
    TransactionOptions,
    Transport,
    UpdateFields,
    UpdateOptions,
    ValueOf,
    WithDecoder,
    WithoutDecoder,
    Work,
} from "surrealdb";
import type { SurrealIterable } from "./iterate.ts";
import type { CallOptions, SurrealPromise } from "./run.ts";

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

/** The forms of a record operation whose options say what it writes, as the core declares them. */
export interface Write<S, What, Fields, Options> {
    <D extends AnyDecoder>(
        what: What,
        options: Fields & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
    ): SurrealPromise<Decoded<D>, CallFailure | SurrealDecodeError>;
    <const O extends Options & CallOptions = Options & CallOptions>(
        what: What,
        options?: WithoutDecoder & Exact<O, Options>,
    ): SurrealPromise<unknown, CallFailure>;
}

// ---------------------------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------------------------

/**
 * The application's credentials, as a function. It is asked again after every reconnect and
 * before a token expires, so it must be safe to call more than once. A throw or a rejection fails
 * the sign-in with `SurrealAuthResolverError`, which holds what was thrown as its `cause`.
 */
export type CredentialsProvider = () => Credentials | PromiseLike<Credentials>;

/** How a session authenticates: the core's `Auth`, or a credentials provider as a function. */
export type PromiseAuth = Auth | CredentialsProvider;

/** The options of a session, with `auth` as the facade takes it. */
export interface PromiseSessionOptions extends Omit<SessionOptions, "auth"> {
    readonly auth?: PromiseAuth;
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

    /** Runs SurrealQL that is not a typed statement. The answer holds one entry per statement. */
    readonly query: {
        <D extends AnyDecoder>(
            query: Query,
            options: QueryFields & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
        ): SurrealPromise<Decoded<D>, CallFailure | SurrealDecodeError>;
        <const O extends QueryOptions & CallOptions = QueryOptions & CallOptions>(
            query: Query,
            options?: WithoutDecoder & Exact<O, QueryOptions>,
        ): SurrealPromise<ReadonlyArray<unknown>, CallFailure>;
    };

    /**
     * Runs an ISO GQL (ISO/IEC 39075) query with the server's GQL engine. Its forms and its answer
     * are `query`'s.
     */
    readonly gql: PromiseQueryable<S>["query"];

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
        <const O extends QueryOptions & CallOptions = QueryOptions & CallOptions>(
            query: Query,
            options?: WithoutDecoder & Exact<O, QueryOptions>,
        ) => SurrealIterable<QueryChunk, CallFailure | SurrealUnsupportedFeatureError>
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
        ): SurrealPromise<Decoded<D>, CallFailure | SurrealDecodeError>;
        <const O extends SelectOptions & CallOptions = SelectOptions & CallOptions>(
            what: RecordTarget,
            options?: WithoutDecoder & Exact<O, SelectOptions> & OneSelection<O>,
        ): SurrealPromise<unknown, CallFailure>;
    };
    readonly create: Write<S, CreateTarget, ContentFields, ContentOptions>;
    readonly upsert: Write<S, RecordTarget, UpdateFields, UpdateOptions>;
    readonly update: Write<S, RecordTarget, UpdateFields, UpdateOptions>;
    readonly insert: {
        <D extends AnyDecoder>(
            into: Table,
            options: InsertFields & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
        ): SurrealPromise<Decoded<D>, CallFailure | SurrealDecodeError>;
        <const O extends InsertOptions & CallOptions>(
            into: Table,
            options: WithoutDecoder & Exact<O, InsertOptions>,
        ): SurrealPromise<unknown, CallFailure>;
    };
    readonly delete: Write<S, RecordTarget, DeleteFields, DeleteOptions>;
    readonly relate: {
        <D extends AnyDecoder>(
            from: RecordId,
            edge: Target,
            to: RecordId,
            options: RelateFields & WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
        ): SurrealPromise<Decoded<D>, CallFailure | SurrealDecodeError>;
        <const O extends RelateOptions & CallOptions = RelateOptions & CallOptions>(
            from: RecordId,
            edge: Target,
            to: RecordId,
            options?: WithoutDecoder & Exact<O, RelateOptions>,
        ): SurrealPromise<unknown, CallFailure>;
    };
    /** The record of the record user the session is signed in as, `$auth`. */
    readonly auth: {
        <D extends AnyDecoder>(
            options: WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
        ): SurrealPromise<Decoded<D>, CallFailure | SurrealDecodeError>;
        <const O extends Plain = Plain>(
            options?: WithoutDecoder & Form<O, Plain>,
        ): SurrealPromise<unknown, CallFailure>;
    };
    /** Calls a function defined in the database, or a built-in one. */
    readonly run: {
        <D extends AnyDecoder>(
            name: string,
            args: ReadonlyArray<unknown>,
            options: WithDecoder<D> & CallOptions & Within<DecoderServices<D>, S>,
        ): SurrealPromise<Decoded<D>, CallFailure | SurrealDecodeError>;
        <const O extends Plain = Plain>(
            name: string,
            args?: ReadonlyArray<unknown>,
            options?: WithoutDecoder & Form<O, Plain>,
        ): SurrealPromise<unknown, CallFailure>;
    };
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
    <const O extends Options & CallOptions = Options & CallOptions>(
        what: Id,
        options?: WithoutDecoder & Exact<O, Options> & BufferKeysOf<O>,
    ): SurrealPromise<LiveSubscription<unknown>, CallFailure>;
};

// ---------------------------------------------------------------------------------------------
// Sessions and the client
// ---------------------------------------------------------------------------------------------

/** A session, as Promises. */
export interface PromiseSession<S> extends PromiseQueryable<S> {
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
    /** True once the session was detached: its calls are refused from then on. */
    readonly closed: (options?: CallOptions) => SurrealPromise<boolean, never>;
    readonly use: (
        target: { readonly namespace?: Namespace; readonly database?: Database },
        options?: CallOptions,
    ) => SurrealPromise<void, CallFailure>;
    readonly set: (
        name: string,
        value: unknown,
        options?: CallOptions,
    ) => SurrealPromise<void, CallFailure>;
    readonly unset: (name: string, options?: CallOptions) => SurrealPromise<void, CallFailure>;
    readonly signin: (
        credentials: Credentials,
        options?: CallOptions,
    ) => SurrealPromise<Tokens, SignInFailure>;
    readonly signup: (
        credentials: Credentials,
        options?: CallOptions,
    ) => SurrealPromise<Tokens, SignInFailure>;
    readonly authenticate: (
        token: AccessToken,
        options?: CallOptions,
    ) => SurrealPromise<void, SignInFailure>;
    readonly invalidate: (options?: CallOptions) => SurrealPromise<void, CallFailure>;
    /** Clears the session on the server: its namespace and database, variables and authentication. */
    readonly reset: (options?: CallOptions) => SurrealPromise<void, CallFailure>;
    /** Revokes a refresh token, the session's own when no tokens are given. SurrealDB 3.0 or later. */
    readonly revoke: (
        tokens?: Tokens,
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
        options?: BatchOptions & CallOptions,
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
            options?: TransactionOptions & CallOptions,
        ) => SurrealPromise<A, TransactionFailure>
    >;

    /** Registers a live query on a table or a record. */
    readonly live: Gate<S, Capability.Live, "live", LiveForms<S, LiveFields, LiveOptions, Target>>;
    /** Attaches to a live query that already exists on the server. It is never restarted. */
    readonly liveOf: Gate<
        S,
        Capability.Live,
        "live",
        LiveForms<S, LiveOfFields, LiveOfOptions, LiveQueryId>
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
    readonly version: (options?: CallOptions) => SurrealPromise<string, CallFailure>;
    readonly health: (options?: CallOptions) => SurrealPromise<void, CallFailure>;
    /** Whether this server's version can do `feature`, by the gates of 2.2.2. */
    readonly supports: (feature: ServerFeature) => boolean;
    /**
     * How the start of the connection's own session ended. Starting `connected` it resolves at
     * once; starting `background` it waits for the start and rejects as the layer would have.
     */
    readonly startup: (options?: CallOptions) => SurrealPromise<void, StartupFailure>;
    /**
     * Runs an Effect program with the client's services. It may need `Surreal` and what the
     * layer provided, and nothing else.
     */
    readonly runEffect: <A, E, R extends S | Surreal>(
        program: Effect.Effect<A, E, R>,
        options?: CallOptions,
    ) => SurrealPromise<A, E>;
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

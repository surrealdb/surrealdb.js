import type {
    CodecOptions,
    Duration,
    RecordId,
    RecordIdValue,
    ShapedCodec,
    Uuid,
    ValueCodec,
} from "@surrealdb/sqon";
import type { ApiRequest } from "../api/api";
import type { ServerError } from "../errors";
import type { Feature } from "../internal/feature";
import type { ReconnectContext } from "../internal/reconnect";
import type { ApiResponse } from "../query/api";
import type { BoundQuery } from "../utils";
import type { AccessRecordAuth, AnyAuth, AuthOrToken, AuthProvider, Token, Tokens } from "./auth";
import type { Nullable } from "./helpers";
import type { Prettify } from "./internal";
import type { LiveMessage } from "./live";
import type { EventPublisher } from "./publisher";
import type { SqlDialect, SqlOptions, SqlResult, SqlStatements } from "./sql";
import type { QueryTrace, TraceKind } from "./trace";

export type Session = Uuid | undefined;
export type QueryResponseKind = "single" | "batched" | "batched-final";
export type ConnectionStatus = "disconnected" | "connecting" | "reconnecting" | "connected";
export type EngineFactory = (context: DriverContext) => SurrealEngine;
export type Codecs = { [K in keyof CodecRegistry]?: (options: CodecOptions) => CodecRegistry[K] };
export type Engines = Record<string, EngineFactory>;
export type DataStream = string | ReadableStream;
export type QueryType = "live" | "kill" | "other";
export type RetryValue = boolean | Partial<RetryOptions>;

/**
 * The registry of codecs supported by the SDK.
 */
export interface CodecRegistry {
    /** Plain CBOR, which every server speaks */
    cbor: ValueCodec<Uint8Array>;
    /**
     * CBOR with the sized numbers of SurrealDB 4.0 (`cbor.2`). A remote connection offers it
     * first and speaks it with a server which picks it, falling back to `cbor` with servers
     * before 4.0. Absent when the connection is to speak `cbor` only: the default when a custom
     * `cbor` codec is given without a `cbor2` one. A `cbor2` factory which returns `undefined`
     * turns it off.
     */
    cbor2?: ValueCodec<Uint8Array>;
    /**
     * The `shaped` format of SurrealDB 4.0: `cbor.2` with each list of result rows written as
     * one block, which announces the rows' shape once rather than repeating every key and type
     * tag per row. A remote connection asks for it first and falls back to the CBOR ladder with
     * a server which does not offer it. Absent when the connection is not to ask for it: the
     * default when a custom `cbor` codec is given without a `shaped` one. A `shaped` factory
     * which returns `undefined` turns it off.
     */
    shaped?: ShapedCodec;
    flatbuffer: ValueCodec<Uint8Array>;
    json: ValueCodec<unknown>;
}

/**
 * The communication contract between the SDK and a SurrealDB datastore.
 *
 * @see https://github.com/surrealdb/surrealdb-protocol
 */
export interface SurrealProtocol {
    // Connection operations
    health(): Promise<void>;
    version(): Promise<VersionInfo>;
    sessions(): Promise<Uuid[]>;
    attach(session: Uuid): Promise<void>;
    detach(session: Uuid): Promise<void>;

    // Session operations
    use(what: Nullable<NamespaceDatabase>, session: Session): Promise<NamespaceDatabase>;
    signup(auth: AccessRecordAuth, session: Session): Promise<Tokens>;
    signin(auth: AnyAuth, session: Session): Promise<Tokens>;
    authenticate(token: Token, session: Session): Promise<void>;
    set(name: string, value: unknown, session: Session): Promise<void>;
    unset(name: string, session: Session): Promise<void>;
    refresh(tokens: Tokens, session: Session): Promise<Tokens>;
    revoke(tokens: Tokens, session: Session): Promise<void>;
    invalidate(session: Session): Promise<void>;
    reset(session: Session): Promise<void>;

    // Transaction operations
    begin(session: Session): Promise<Uuid>;
    commit(txn: Uuid, session: Session): Promise<void>;
    cancel(txn: Uuid, session: Session): Promise<void>;

    // Data management operations
    importSql(data: string | Blob | ReadableStream, request?: RequestOptions): Promise<void>;
    exportSql(
        options: Partial<SqlExportOptions>,
        request?: RequestOptions,
    ): Promise<Response | string>;
    /**
     * Export a SurrealML model.
     *
     * @deprecated SurrealDB 4.0 removed SurrealML, so this works only against a server on
     * SurrealDB 3.x or earlier. It will be removed in the next major version.
     */
    exportMlModel(
        options: MlExportOptions,
        request?: RequestOptions,
    ): Promise<Response | Uint8Array>;

    // Query operations
    query<T>(
        query: BoundQuery,
        session: Session,
        txn?: Uuid,
        options?: RequestOptions,
    ): AsyncIterable<QueryChunk<T>>;
    gql<T>(
        query: BoundQuery,
        session: Session,
        txn?: Uuid,
        options?: RequestOptions,
    ): AsyncIterable<QueryChunk<T>>;
    liveQuery(id: Uuid): AsyncIterable<LiveMessage>;

    // API operations
    api<T>(
        path: string,
        request: ApiRequest<unknown>,
        session: Session,
        txn?: Uuid,
        options?: RequestOptions,
    ): Promise<ApiResponse<T>>;
}

/**
 * Options for a single request made to an engine
 */
export interface RequestOptions {
    /**
     * Abandon the request when this signal aborts.
     *
     * An engine honouring it stops waiting for the answer, releases what the request holds,
     * and fails with the reason of the signal. Whether the server also stops executing is up
     * to the protocol: where it has no way of being told, it carries on and the answer is
     * discarded on arrival.
     *
     * Engines are free to ignore it. The SDK stops waiting on its own either way, so an
     * engine which does only misses the chance to release resources early.
     */
    signal?: AbortSignal;

    /**
     * Whether the caller asked for the answer to be streamed, as opposed to being content with
     * it however it arrives.
     *
     * A query is streamed when the server can, which is invisible: it is answered the same either
     * way, so a query which cannot be streamed - because it is inside a transaction, or the driver
     * was configured not to - is quietly buffered instead. A caller who asked for a stream has
     * said that it wants one, and an engine which can stream it honours that where it would
     * otherwise have declined, and says so when it cannot, rather than quietly serving something
     * else. A server which does not stream at all still answers, buffered, as it always has.
     *
     * Engines which do not stream ignore it.
     */
    stream?: boolean;

    /**
     * The kinds of trace to ask the server to report with the answer of a query: the graph its
     * statements walked. Each is delivered with the frame, or the result, it belongs to.
     *
     * Engines which do not speak a protocol with the option ignore it, and a server which does
     * not know it refuses it.
     */
    trace?: readonly TraceKind[];

    /**
     * Report how much of the body of the request has been uploaded, for a request which uploads
     * one, such as an import.
     *
     * Engines which cannot tell, or which upload nothing, ignore it.
     */
    uploadProgress?: ProgressCallback;
}

/**
 * How far an import or an export has got.
 */
export interface TransferProgress {
    /** The number of bytes transferred so far */
    loaded: number;
    /** The number of bytes there are to transfer in all, when that is known */
    total?: number;
}

/**
 * Called each time more of an import or an export has been transferred.
 */
export type ProgressCallback = (progress: TransferProgress) => void;

/**
 * Options for a single request which is made as another identity than the session
 */
export interface CredentialedRequestOptions extends RequestOptions {
    /**
     * Credentials to present for this request only, instead of those of the session. The
     * session itself is neither used for authentication nor changed. An access token, or
     * authentication details which are exchanged for one.
     */
    credential: AuthOrToken;
    /**
     * The dialect to run the query as, `"sql"` (SurrealQL) unless it is `"gql"` (ISO GQL).
     */
    dialect?: "sql" | "gql";
}

/** Receives unmanaged live notifications synchronously in transport receipt order. */
export interface LiveQuerySubscriber {
    message(message: LiveMessage): void;
    overflow(limit: number, serverKilled: boolean): void;
    error(error: unknown): void;
}

/** An engine responsible for communicating with a SurrealDB datastore. */
export interface SurrealEngine extends SurrealProtocol, EventPublisher<EngineEvents> {
    /**
     * Attach a synchronous unmanaged subscriber and report any loss before attachment.
     * The release function accepts the terminal error, when one ended delivery.
     */
    subscribeLiveQuery?(id: Uuid, subscriber: LiveQuerySubscriber): (error?: Error) => void;

    features: Set<Feature>;
    open(state: ConnectionState): void;
    close(): Promise<void>;

    /**
     * Called once a connection is established and its sessions are restored, so that what was
     * waiting for it can be sent.
     *
     * @param version The version the server reported, when it is known.
     */
    ready(version?: string): void;

    /**
     * Run a query as a different identity than the one of the session, for this query only.
     * The session is neither used for authentication nor changed.
     *
     * Only implemented by engines which present credentials with every request, and which
     * declare `Features.PerRequestAuth`. A query which is to run as someone else is never
     * run through `query()`, so an engine, or something wrapping one, which does not implement
     * this method refuses the query rather than running it as the session. The options are those
     * of `query()`, with the credential in addition, so that a query is abandoned by a signal the
     * same way whoever it is run as.
     */
    queryAs?<T>(
        query: BoundQuery,
        session: Session,
        txn: Uuid | undefined,
        options: CredentialedRequestOptions,
    ): AsyncIterable<QueryChunk<T>>;

    /**
     * Import as a different identity than the one of the connection, for this import only, as
     * `queryAs()` does for a query. Implemented by the same engines, and refused by the rest.
     */
    importSqlAs?(
        data: string | Blob | ReadableStream,
        request: CredentialedRequestOptions,
    ): Promise<void>;

    /**
     * Export as a different identity than the one of the connection, for this export only. See
     * `importSqlAs()`.
     */
    exportSqlAs?(
        options: Partial<SqlExportOptions>,
        request: CredentialedRequestOptions,
    ): Promise<Response | string>;

    /**
     * Export a SurrealML model as a different identity than the one of the connection, for this
     * export only. See `importSqlAs()`.
     *
     * @deprecated SurrealDB 4.0 removed SurrealML, so this works only against a server on
     * SurrealDB 3.x or earlier. It will be removed in the next major version.
     */
    exportMlModelAs?(
        options: MlExportOptions,
        request: CredentialedRequestOptions,
    ): Promise<Response | Uint8Array>;

    /**
     * Run PostgreSQL or MySQL text with the `pgsql` or `mysql` method. Only implemented by
     * remote engines, as an embedded engine has no SQL front end.
     */
    sql?<T>(
        dialect: SqlDialect,
        statements: SqlStatements,
        vars: Record<string, unknown> | undefined,
        options: SqlOptions | undefined,
        session: Session,
    ): Promise<SqlResult<T>>;

    /**
     * Invoke a custom API as a different identity than the one of the session, for this call
     * only. See `queryAs()`.
     */
    apiAs?<T>(
        path: string,
        request: ApiRequest<unknown>,
        session: Session,
        txn: Uuid | undefined,
        options: CredentialedRequestOptions,
    ): Promise<ApiResponse<T>>;
}

/**
 * The events emitted by a SurrealDB engine
 */
export type EngineEvents = {
    connected: [];
    reconnecting: [];
    disconnected: [];
    error: [Error];
};

/**
 * Options used to configure behavior of the SurrealDB driver
 */
export interface DriverOptions {
    engines?: Engines;
    codecs?: Codecs;
    codecOptions?: CodecOptions;
    websocketImpl?: typeof WebSocket;
    fetchImpl?: typeof fetch;
    /**
     * Extra options merged into the `init` of every request the HTTP engine makes with `fetch`,
     * such as `cache`, `priority`, `credentials` or `keepalive`.
     *
     * Unlike `fetchImpl`, which replaces `fetch` altogether, these only add to the request. The
     * `method`, `headers`, `body` and `signal` of a request belong to the SDK and cannot be set.
     */
    fetchOptions?: FetchOptions;
    /**
     * Stream query results from the server as they are produced, instead of receiving
     * them in a single response, on engines and servers which support it.
     *
     * Streaming lowers the time until the first result and avoids decoding one large
     * response, and is transparent for a query which is simply awaited: results, errors, and
     * statistics are the same either way. That is the query this governs. One sent inside a
     * transaction created with `.begin()` is not streamed, and neither is one when this is
     * `false`; a server without support for streaming is detected and used as before.
     *
     * A query which asks for a stream - `.stream()`, `.rows()` or `.statements()` - is not
     * governed by it. It is streamed inside a transaction, and in spite of this being `false`,
     * and is answered buffered only by a server which cannot stream. To guarantee that no
     * streaming request is ever sent, do not ask for one.
     *
     * @default true
     */
    streaming?: boolean;
    /**
     * Ask the server for the `shaped` format, which SurrealDB 4.0 adds: `cbor.2` with each list
     * of result rows written as one block, announcing the rows' shape once instead of repeating
     * every key and type tag on every row. Rows decode to the same values either way.
     *
     * Off by default, because asking for it costs something against a server which does not
     * offer it, and every server before 4.0 is one:
     *
     * - Over WebSocket `shaped` has to be offered alone, so a server which does not know the
     *   name fails the handshake and the connection is made a second time offering the CBOR
     *   ladder. That is one extra round trip on the first connect.
     * - Over HTTP a server which speaks `cbor.2` but was built without `shaped` answers a
     *   shaped `Accept` in plain `cbor` rather than refusing it, which would widen that one
     *   response's sized numbers. The SDK stops asking after such an answer, so this is
     *   bounded, but it is a reason not to ask unasked.
     *
     * Turn it on against a 4.0 server built with the format.
     *
     * @default false
     */
    shaped?: boolean;
    /**
     * The interval in milliseconds between keepalive ping messages sent to the server.
     * When set to 0, automatic keepalive pings are disabled.
     *
     * @default 30_000 (30 seconds)
     */
    pingInterval?: number;
    /**
     * The amount of time in milliseconds to wait for a pong response before assuming
     * the connection is dead and closing the socket.
     *
     * @default 10_000 (10 seconds)
     */
    pongTimeout?: number;
}

/**
 * Options which can be merged into the `init` of a `fetch` request made by the SDK
 */
export type FetchOptions = Omit<RequestInit, "method" | "headers" | "body" | "signal">;

/**
 * Options used to customize a specific connection to a SurrealDB datastore
 */
export interface ConnectOptions {
    /**
     * The namespace to use for this connection.
     */
    namespace?: string;
    /**
     * The database to use for this connection.
     */
    database?: string;
    /**
     * Authentication details to use when connecting, or a function computing them. The details
     * may be a token, or anything accepted by `.signin()`: a system user, record access
     * `variables`, a bearer access `key`, or a system user signing in through an `access` method.
     * Unlike when using the `.signin()` method, the provided authentication details may be used
     * for all sessions and will be reused when a session expires.
     *
     * When a callback is specified returning a Promise, the SDK will wait with signaling the connection as connected
     * until the Promise is resolved. If the callback throws, or returns something unusable, the
     * connection fails with an `AuthResolverError`.
     *
     * When `.signin()`, `.signup()`, or `.authenticate()` is used this property will be ignored for the duration of the session.
     *
     * To evaluate the function as requests are made instead, so that a token which is rotated
     * out of band is picked up, or because the connection is not long lived, pass a resolver
     * with `when: "request"`. By default the function is evaluated for every request, which is
     * what a resolver needs when its answer depends on who is asking. Set `cache` to reuse a
     * credential until shortly before it expires, which suits an identity which is the same for
     * everyone, such as a service token which is rotated, and which must then not depend on the
     * current request. No timers are scheduled, and nothing is resolved when connecting.
     *
     * Over HTTP the credential is sent as the `Authorization` header of the request. Over
     * WebSocket the session is authenticated again whenever the credential changes, before the
     * request is sent. The credential belongs to the session, so requests which need different
     * identities must use `.as()` (HTTP) or separate sessions (WebSocket).
     *
     * When renewing the session fails, the renewal is tried again with backoff until it
     * succeeds or the token expires, and the session is invalidated then. The delays are those of
     * `reconnect`, which can turn retrying off, and its `attempts` do not apply. The `error`
     * event reports the first failure of a renewal, and the last one when the session is
     * invalidated, and not every attempt in between. Signing in again, invalidating or closing the
     * session, and closing the connection end the retries. Credentials which are resolved for each
     * request are not renewed in the background.
     *
     * @example Who is asking decides the identity, so the function is evaluated for every request
     * ```ts
     * await db.connect("https://example.surrealdb.com", {
     *     namespace: "app",
     *     database: "app",
     *     authentication: {
     *         resolve: () => requestContext.getStore()?.token ?? null,
     *         when: "request",
     *     },
     * });
     * ```
     *
     * @example A service token which is rotated, the same for everyone, and reused until it expires
     * ```ts
     * await db.connect("https://example.surrealdb.com", {
     *     namespace: "app",
     *     database: "app",
     *     authentication: {
     *         resolve: async () => await fetchServiceToken(),
     *         when: "request",
     *         cache: "until-expiry",
     *     },
     * });
     * ```
     */
    authentication?: AuthProvider;
    /**
     * Automatically check for version compatibility on connect. When the version is not supported,
     * an error will be thrown and the connection will not be established.
     *
     * @default true
     */
    versionCheck?: boolean;
    /**
     * Automatically invalidate sessions when the access token expires.
     *
     * When set to `false` (the default), the driver will attempt to renew the session through a
     * series of steps:
     *
     * 1. Attempt to reuse the previous access token
     * 2. Attempt to issue a new access token using the refresh token
     * 3. Attempt to invoke the authentication provider
     *
     * If none of these steps succeed, the session will be invalidated regardless.
     *
     * This does not apply to credentials which are resolved for each request, as those are
     * not renewed in the background. They are resolved again by the request which needs them.
     *
     * @default false
     */
    invalidateOnExpiry?: boolean;
    /**
     * The amount of time in seconds before the expected expiry of the session token to attempt
     * a renewal or invalidation of the session. When the session duration is shorter than the
     * expiry margin, the margin is skipped and the token expiry is used as the delay.
     *
     * For credentials which are resolved for each request, it is how long before the expiry of
     * a token it stops being reused.
     *
     * @default 60
     */
    expiryMargin?: number;
    /**
     * Configure reconnect behavior for supported engines (WebSocket).
     *
     * - When set to `false`, the driver will remain disconnected after a connection is lost.
     * - When set to `true`, the driver will attempt to reconnect using default options.
     * - When set to an object, the driver will attempt to reconnect using the provided options.
     *
     * The delays are also those with which a failed renewal of the session is tried again, see
     * `authentication`.
     *
     * @default true
     */
    reconnect?: boolean | Partial<ReconnectOptions>;
    /**
     * Configure the default retry behavior used to automatically replay work that fails due
     * to a transaction conflict under concurrent load.
     *
     * This default is used by the `transaction()` helper and by queries marked with `.retry()`.
     * Registering and killing live queries always retries a conflict, with these options, as
     * neither does anything when it conflicts. It is disabled by default otherwise; auto-retrying must be opted into explicitly because replaying
     * a non-atomic, multi-statement query could apply some statements more than once.
     *
     * - When set to `false` (the default), no work is retried automatically.
     * - When set to `true`, retry is enabled using default options.
     * - When set to an object, retry is enabled using the provided options.
     *
     * @remarks
     * Automatic retry is supported by this SDK from **v2.1.0**. Conflict detection relies on
     * the structured `TransactionConflict` error introduced in **SurrealDB 3.1.0**; against
     * older servers, supply a custom {@link RetryOptions.retryable} predicate.
     *
     * @default false
     */
    retry?: boolean | Partial<RetryOptions>;
    /**
     * The longest, in milliseconds, to wait for the answer to a query before giving up on it.
     *
     * This is a client side limit: it stops the SDK from waiting, and nothing more. The server is
     * not told, and may well carry on and apply a write the SDK has stopped waiting for. To have
     * the server stop a query itself, use the `TIMEOUT` clause, which the query builders expose as
     * `.timeout()`.
     *
     * A query which exceeds the limit fails with the `TimeoutError` `DOMException` of
     * `AbortSignal.timeout()`, so that it can be told apart from an abort requested through a
     * signal, which fails with the reason of that signal.
     *
     * The limit applies to each request separately, so a query retried after a transaction
     * conflict gets a fresh one for every attempt, and to queries only, which includes a list of
     * queries and an atomic `transaction()`: it does not apply to signing in, selecting a
     * namespace, the `begin` and `commit` of an interactive transaction, nor to import and export,
     * which are long running and streamed, and take a limit of their own with `.requestTimeout()`.
     * It starts when
     * the request is sent, and does not include waiting for a connection to be established. To
     * bound the whole of an operation, including retries and connection waits, pass
     * `AbortSignal.timeout()` to `.signal()` instead.
     *
     * A query can override the limit with `.requestTimeout()`, which is the only way to allow
     * one longer than the default. `0` disables it.
     *
     * @default 0 (no limit)
     */
    requestTimeout?: number;
    /**
     * Count the time a request waits for the connection towards its `requestTimeout`, so one made
     * while reconnecting fails with a `TimeoutError` rather than waiting as long as that takes.
     *
     * @default false
     */
    requestTimeoutIncludesWait?: boolean;
    /**
     * The interval in milliseconds between keepalive ping messages sent to the server.
     * When set to 0, automatic keepalive pings are disabled.
     *
     * @default 30_000 (30 seconds)
     */
    pingInterval?: number;
    /**
     * The amount of time in milliseconds to wait for a pong response before assuming
     * the connection is dead and closing the socket.
     *
     * @default 10_000 (10 seconds)
     */
    pongTimeout?: number;
}

/**
 * Options to configure reconnect behavior
 */
export interface ReconnectOptions {
    /** Reconnect after a connection has unexpectedly dropped */
    enabled: boolean;
    /** How many attempts will be made at reconnecting, -1 for unlimited */
    attempts: number;
    /** The minimum amount of time in milliseconds to wait before reconnecting */
    retryDelay: number;
    /** The maximum amount of time in milliseconds to wait before reconnecting */
    retryDelayMax: number;
    /** The amount to multiply the delay by after each failed attempt */
    retryDelayMultiplier: number;
    /** A float percentage to randomly offset each delay by  */
    retryDelayJitter: number;
    /** Handle errors caught during reconnecting */
    catch?: (error: Error) => boolean;
    /**
     * Whether a call written to a connection that dropped is sent again after reconnecting, which
     * can apply a write twice. When `false`, it fails with a {@link CallTerminatedError} instead.
     *
     * @default true
     */
    resendPending?: boolean;
}

/**
 * Options to configure automatic retry behavior for transaction conflicts.
 *
 * @remarks
 * Supported by this SDK from **v2.1.0**. By default, retries are triggered only by the
 * structured `TransactionConflict` error emitted by **SurrealDB 3.1.0 and later**. To
 * customize what counts as retryable (for example, to support older servers), provide a
 * {@link RetryOptions.retryable} predicate.
 */
export interface RetryOptions {
    /** Whether retry is enabled. When `false`, work is executed once and conflicts are surfaced as-is */
    enabled: boolean;
    /** How many attempts will be made at retrying, -1 for unlimited */
    attempts: number;
    /** The minimum amount of time in milliseconds to wait before retrying */
    retryDelay: number;
    /** The maximum amount of time in milliseconds to wait before retrying */
    retryDelayMax: number;
    /** The amount to multiply the delay by after each failed attempt */
    retryDelayMultiplier: number;
    /** A float percentage to randomly offset each delay by */
    retryDelayJitter: number;
    /**
     * Decide whether a caught error should trigger a retry.
     *
     * Defaults to {@link isRetryableConflict}, which matches the structured
     * `TransactionConflict` error emitted by SurrealDB 3.1.0+. Provide your own predicate to
     * override or extend this — for example, to retry on additional error kinds, or to detect
     * conflicts reported by an older server that does not emit the structured error.
     *
     * The predicate receives the thrown error and returns `true` to retry it. It fully
     * replaces the default check when provided.
     *
     * @example Match conflicts by message (e.g. for servers older than 3.1.0)
     * ```ts
     * const db = new Surreal({
     *     retry: {
     *         retryable: (error) => {
     *             if (!(error instanceof ServerError)) return false;
     *             const message = error.message.toLowerCase();
     *             return message.includes("conflict") || message.includes("can be retried");
     *         },
     *     },
     * });
     * ```
     */
    retryable?: (error: unknown) => boolean;
}

/**
 * Options to configure a stateless, atomic `transaction()`.
 */
export interface TransactionOptions {
    /**
     * Replay the whole transaction when it fails due to a transaction conflict.
     *
     * Defaults to the `retry` behavior configured on the connection. The queries passed to
     * `transaction()` are sent as one atomic request, so replaying them is always safe.
     *
     * As for any retry, a conflict is only recognized by default when the server reports it as a
     * structured `TransactionConflict`, which SurrealDB 3.1.0 and later do. For earlier versions
     * give a `retryable` predicate, which is passed the error which made the transaction fail.
     */
    retry?: RetryValue;
    /**
     * Abandon the transaction when this signal aborts.
     *
     * If the signal has already aborted, nothing is sent. If it aborts later, the transaction stops
     * waiting for the server and fails with the `reason` of the signal, as it is, and a transaction
     * waiting to be retried is not retried again. Combined with the signal of the view it is called
     * on, if it was made with `withSignal()`: the transaction is abandoned when either aborts.
     *
     * Aborting means "stop waiting", and nothing more. The transaction was sent as a single request,
     * which the server may well carry on to run, and **it may or may not have been committed**.
     */
    signal?: AbortSignal;
    /**
     * How long to wait for the server to answer, in milliseconds, before giving up with a
     * `TimeoutError`, as for `requestTimeout` of the connection, which is the default. `0` waits
     * without limit.
     *
     * It applies to each attempt, so a transaction which is retried gets the full time for every
     * attempt. As for a signal, the transaction may or may not have been committed when it expires.
     */
    requestTimeout?: number;
    /**
     * Run the transaction as a different identity than the one of the session, for this transaction
     * only: an access token, or authentication details which are exchanged for one. The transaction
     * is one request, so it is the one request which carries the credential, as `.as()` does for a
     * query. As for `.as()`, this needs an engine which presents credentials with every request,
     * which is HTTP, and anything else rejects the transaction rather than run it as the session.
     * Queries which are passed to the transaction cannot be run `.as()` someone themselves.
     */
    as?: AuthOrToken;
}

/**
 * A query builder, such as the one returned by `select()`, `create()`, `update()`,
 * `upsert()`, `delete()`, `insert()`, `relate()`, `run()`, `auth()` or `api()`, which can
 * be compiled into the {@link BoundQuery} it would send.
 */
export interface CompilableQuery {
    compile(): BoundQuery;
}

/**
 * A query which exposes the {@link BoundQuery} it will send as `inner`, such as the `Query`
 * returned by `query()`.
 */
export interface InnerQuery {
    readonly inner: BoundQuery;
}

/**
 * Anything which can be combined with other queries by `query([...])` or `transaction([...])`.
 *
 * - A `string` of SurrealQL, which carries no bindings
 * - A {@link BoundQuery}, such as one created by the `surql` template tag
 * - A query builder, which contributes the statement it compiles to
 * - A `Query` returned by `query()`, which contributes its inner query
 *
 * Only the statements and their bindings are taken from an input. Anything configured on a
 * builder or `Query` itself, such as `.json()`, `.retry()`, `.signal()` or `.requestTimeout()`, is
 * ignored in favor of the combined query's own configuration: to abandon the combined query, call
 * `.signal()` on it, or call `query()` on a view made with `withSignal()`.
 */
export type QueryLike = string | BoundQuery | CompilableQuery | InnerQuery;

export interface ConnectionSession {
    id: Session;
    namespace: string | undefined;
    database: string | undefined;
    accessToken: string | undefined;
    refreshToken: string | undefined;
    variables: Record<string, unknown>;
    authRenewal: ReturnType<typeof setTimeout> | undefined;
    authOverriden: boolean;
}

/**
 * The current state of a connection to a SurrealDB datastore
 */
export interface ConnectionState {
    url: URL;
    reconnect: ReconnectContext;
    retry: RetryOptions;
    requestTimeout?: number;
    requestTimeoutIncludesWait?: boolean;
    pingInterval?: number;
    pongTimeout?: number;
    rootSession: ConnectionSession;
    sessions: Map<Uuid, ConnectionSession>;
    /**
     * Supplies the credential to present for each request, for engines which present
     * credentials with every request. Only set when the connection resolves credentials
     * per request.
     */
    credentials?: CredentialSource;
}

/**
 * Supplies the credential an engine presents with a request.
 */
export interface CredentialSource {
    /**
     * Resolve the token to present for a request on a session. Resolves to undefined when
     * the request is to be made without credentials.
     *
     * @param session The session the request is made on
     * @param rejected A token which the server has just refused, which is not handed out again
     * @param signal The signal of the request, which a resolution that has not begun yet is not
     * run for once it has aborted
     */
    token(session: Session, rejected?: Token, signal?: AbortSignal): Promise<Token | undefined>;
}

export type { CodecOptions, ValueCodec };

/**
 * Context information passed to each controller and engine
 */
export interface DriverContext {
    options: DriverOptions;
    uniqueId: () => string;
    codecs: CodecRegistry;
}

/**
 * Represents a record response
 */
export type RecordResult<T> = Prettify<
    T extends object
        ? T extends { id: infer Id }
            ? Id extends RecordId
                ? T
                : Id extends RecordIdValue
                  ? { id: RecordId<string, Id> } & Omit<T, "id">
                  : { id: RecordId } & Omit<T, "id">
            : { id: RecordId } & T
        : { id: RecordId }
>;

/**
 * SurrealDB version information
 */
export interface VersionInfo {
    version: string;
}

/**
 * A combination of namespace and database
 */
export interface NamespaceDatabase {
    namespace?: string;
    database?: string;
}

/**
 * SurrealQL exporting options
 */
export interface SqlExportOptions {
    users: boolean;
    accesses: boolean;
    params: boolean;
    functions: boolean;
    analyzers: boolean;
    apis: boolean;
    buckets: boolean;
    modules: boolean;
    configs: boolean;
    tables: boolean | string[];
    versions: boolean;
    records: boolean;
    sequences: boolean;
    v3: boolean;
}

/**
 * SurrealML model exporting options
 *
 * @deprecated SurrealDB 4.0 removed SurrealML, so exporting a model works only against a server
 * on SurrealDB 3.x or earlier. It will be removed in the next major version.
 */
export interface MlExportOptions {
    name: string;
    version: string;
}

/**
 * Query statistics
 *
 * Over HTTP and WebSocket, and in the embedded engines, SurrealDB reports only how long a
 * statement took. The counts are `-1`, which means the server did not report them, not that
 * nothing was received or scanned.
 */
export interface QueryStats {
    /** The number of records returned, or `-1` when it was not reported */
    recordsReceived: number;
    /** The number of bytes returned, or `-1` when it was not reported */
    bytesReceived: number;
    /** The number of records scanned, or `-1` when it was not reported */
    recordsScanned: number;
    /** The number of bytes scanned, or `-1` when it was not reported */
    bytesScanned: number;
    /** How long the statement took to execute, as reported by the server */
    duration: Duration;
}

/**
 * A single chunk returned from a query stream
 */
export interface QueryChunk<T> {
    query: number;
    batch: number;
    kind: QueryResponseKind;
    stats?: QueryStats;
    result?: T[];
    type?: QueryType;
    error?: ServerError;
    /**
     * The trace which arrived with this chunk, as the server sent it. It belongs to the statement
     * and not to the rows of the chunk, and a statement which fails retracts it with its rows.
     */
    trace?: QueryTrace;
}

/**
 * A single successful response from a query
 */
export type QueryResponseSuccess<T = unknown> = {
    success: true;
    stats?: QueryStats;
    type: "live" | "kill" | "other";
    result: T;
    /**
     * What the statement reported about the graph it walked, for a query which asked for a trace.
     * The entries of every frame it was sent on are held as they were sent, so one can repeat.
     */
    trace?: QueryTrace;
};

/**
 * A single failure response from a query
 */
export type QueryResponseFailure = {
    success: false;
    stats?: QueryStats;
    error: ServerError;
};

/**
 * A single response from a query
 */
export type QueryResponse<T = unknown> = QueryResponseSuccess<T> | QueryResponseFailure;

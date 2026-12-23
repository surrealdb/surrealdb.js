/**
 * The transport contract (decisions 15, 30 and 34).
 *
 * A transport carries calls, not bytes: one RPC call in, its answer out. The WebSocket transport
 * is built on the connection machine, the HTTP transport is one `fetch` per call, and the embedded
 * engines adapt their own interface. What only some transports can do is not on this contract:
 * each is a capability, a service of its own that the transport's layer provides beside it, and
 * whose operations are declared here.
 *
 * Every capability's value holds the `ConnectionId` of the transport that granted it. The id is
 * sealed: only `connection()` makes one, and each is a new identity, so an object literal with a
 * made-up identity does not compile, and an operation can tell by reference whether a capability
 * in its context belongs to its own client's transport (`other-connection` in `v3/TYPES.md`).
 * That is decision 30's limit, and no more: a program that sets out to can still write a value
 * around a genuine identity, its own transport's `connection` or a new one from `connection()`.
 * The key stops a capability being assumed by accident; the run-time check by reference is what
 * refuses one of another connection.
 *
 * This file declares types, the one value they need, `connection`, and `sessionLedger`, which a
 * transport keeps its session view with. The transports are the `transport` and `engines` lanes'.
 */
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type * as Stream from "effect/Stream";
import type {
    AccessToken,
    Database,
    LiveQueryId,
    Namespace,
    RefreshToken,
    SessionId,
    TransactionId,
} from "../Brand.ts";
import type * as Capability from "../Capability.ts";
import type {
    RpcMethod,
    ServerFailure,
    ServerFeature,
    SurrealAuthResolverError,
    SurrealCallTerminatedError,
    SurrealConnectError,
    SurrealConnectionUnavailableError,
    SurrealEncodeError,
    SurrealEndpointTerminatedError,
    SurrealHttpError,
    SurrealLiveClosedError,
    SurrealTimeoutError,
    SurrealUnsupportedFeatureError,
    SurrealUnsupportedVersionError,
    SurrealUsageError,
    TransportFailure,
} from "../errors.ts";
import type { ProvidedAuth } from "../Session.ts";
import type { QueryTrace } from "../Trace.ts";
import type { HttpUrl, WebSocketUrl } from "../Url.ts";
import type { HttpOptions } from "./Http.ts";
import type { WebSocketOptions } from "./WebSocket.ts";

// ---------------------------------------------------------------------------------------------
// The identity of a connection
// ---------------------------------------------------------------------------------------------

/** The identity of one transport's connection. An instance of a class this file does not export. */
class ConnectionRecord {
    readonly #connection = true;

    constructor() {
        Object.freeze(this);
    }

    /** True for every identity `connection` made. It reads a private field. */
    get genuine(): boolean {
        return this.#connection;
    }
}

/**
 * The identity of one transport's connection. Sealed: it is an instance of a private class, so an
 * object with the same properties is not one, and a copy made with a spread is not one either.
 */
export type ConnectionId = ConnectionRecord;

/**
 * Makes the identity of a new connection. A transport calls it once, when its layer is built, and
 * puts it in its own shape and in every capability it grants. It takes nothing, so it can make a
 * new identity and never one that exists.
 */
export const connection = (): ConnectionId => new ConnectionRecord();

// ---------------------------------------------------------------------------------------------
// What a transport offers
// ---------------------------------------------------------------------------------------------

/** One RPC call: the method of 2.2.2 and its parameters, on a session and in a transaction. */
export interface Call {
    readonly method: RpcMethod;
    readonly params: ReadonlyArray<unknown>;
    readonly session?: SessionId;
    readonly transaction?: TransactionId;
    /**
     * This call's deadline, in place of the transport's `requestTimeout`. The transport, which
     * owns the write, applies it, so its `SurrealTimeoutError` says `sent: false` only for a call
     * known not to have been written (ruling 12 on N18). A caller that times a call out itself
     * cannot know, and must say the outcome is unknown.
     */
    readonly timeout?: Duration.Input;
    /** What undoes this call's answer if it comes after the deadline: a new call, sent once. Pure. */
    readonly compensate?: (answer: unknown) => Call | undefined;
}

/**
 * A call that carries a check, made again in the turn the call is about to be written: a call
 * that waited for a connection may have outlived what admitted it, such as the transaction it
 * belongs to (decision 33). The check gives the error the call fails with, unsent, or `undefined`
 * when the call may go. It runs inside the transport's synchronous section, so it must be plain
 * synchronous code that does not throw. A transport that sends a call in the turn it is made
 * checks nothing more than the admission did.
 */
export interface CheckedCall extends Call {
    readonly recheck: () => SurrealUsageError | undefined;
}

/**
 * One call, one answer: the value of the answer, not decoded. A call that carries a check can
 * fail with the check's error too; one that carries none cannot.
 */
export interface TransportRequest {
    (call: CheckedCall): Effect.Effect<unknown, RequestFailure | SurrealUsageError>;
    (call: Call): Effect.Effect<unknown, RequestFailure>;
}

/**
 * What a call to a transport can fail with: the transport's own failures and the server's ten
 * kinds. Not `SurrealUsageError`, which the client gives before a call reaches its transport.
 */
export type RequestFailure = TransportFailure | ServerFailure;

/**
 * What the health check can fail with: the request, the server's answer that it is unwell, or
 * the transport's closing.
 */
export type HealthFailure =
    | SurrealCallTerminatedError
    | SurrealHttpError
    | SurrealConnectionUnavailableError
    | SurrealTimeoutError<true>
    | SurrealTimeoutError<false>;

/** The state of a connection, as the caller sees it. */
export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "closed";

/** A value that can be read and watched, and not written (decision 35). */
export interface Subscribable<out A> {
    readonly current: Effect.Effect<A>;
    readonly changes: Stream.Stream<A>;
}

/**
 * Why a transport could not make its first connection ready (decision 23): the dial failed until
 * the reconnect schedule gave up, or the server's version is out of range, which is not retried.
 */
export type ReadyFailure = SurrealConnectError | SurrealUnsupportedVersionError;

/** The application's credentials provider for a session. It must be safe to ask again. */
export type CredentialsProvider = Effect.Effect<ProvidedAuth, SurrealAuthResolverError>;

/**
 * What a transport holds of one session, from the calls it carried and their outcomes (N03): the
 * one owner of what a session is. The client keeps no copy: its `namespace`, `database`,
 * `variables` and `accessToken`, and what `fork` and `revoke` send, are read from this.
 */
export interface SessionView {
    /** The namespace and database as the server answered `use`, or as asked of a 2.x server. */
    readonly namespace: Namespace | undefined;
    readonly database: Database | undefined;
    /** A copy of each variable, as the wire carries it: changing it changes nothing. */
    readonly variables: Readonly<Record<string, unknown>>;
    readonly access: AccessToken | undefined;
    readonly refresh: RefreshToken | undefined;
    /**
     * True once the caller signed the session in itself, or may have, since its provider was
     * handed over: the provider is then never used for it again (2.2.2's `authOverriden`).
     */
    readonly own: boolean;
    /** The provider a restore or a fork may use: none when there is none, or when `own`. */
    readonly provider: CredentialsProvider | undefined;
}

/**
 * How a session was authenticated again after a reconnect (decision 24): with its access token
 * while it was still valid, with the application's credentials provider, with its refresh token,
 * or not at all, when none of those was there or worked.
 */
export type RestoredAuthentication = "token" | "credentials" | "refresh" | "unauthenticated";

/**
 * Why one way of authenticating a session again did not work: the server refused the token, the
 * provider's credentials or the refresh token, or the provider itself failed.
 */
export type RestoreRefusal = ServerFailure | SurrealAuthResolverError;

/** One session restored on a new connection, before the calls that waited were released. */
export interface Restored {
    /** The session: `undefined` is the connection's own. */
    readonly session: SessionId | undefined;
    readonly authentication: RestoredAuthentication;
    /**
     * Each way that was tried and did not work, in the order it was tried. A session restored
     * `unauthenticated` after its provider failed holds the provider's failure here.
     */
    readonly refusals: ReadonlyArray<RestoreRefusal>;
    /**
     * Each restore call the server refused, which the transport no longer restores (N02): a
     * variable the server will not set, or a selection it will not make. The session is restored
     * without it and the calls that waited are released.
     */
    readonly dropped?: ReadonlyArray<DroppedRestore>;
    /**
     * The tokens the session was given when this restore signed it in again or refreshed it:
     * the client's tokens are these from then on (N03). Left out when the session kept its token
     * or was restored unauthenticated. Over HTTP the same report is given when a 401 renewed a
     * session's token.
     */
    readonly access?: AccessToken;
    readonly refresh?: RefreshToken | undefined;
}

/** A restore call the server refused, and what the transport stopped restoring for it. */
export interface DroppedRestore {
    readonly method: "attach" | "use" | "let";
    /** The variable a refused `let` set. */
    readonly variable?: string;
    readonly error: ServerFailure;
}

/**
 * What every transport offers.
 *
 * The last three members are for a transport that keeps a connection's state across a reconnect
 * or carries it with every call. A transport that has nothing to wait for, no session state to
 * keep and nothing to restore, such as an embedded engine, leaves them out, and a caller treats
 * a missing member as "nothing to do".
 */
export interface TransportShape {
    /** The identity of this transport's connection. Every capability it grants holds the same. */
    readonly connection: ConnectionId;
    /** One call, one answer: the value of the answer, not decoded (`TransportRequest`). */
    readonly request: TransportRequest;
    /** Whether this server's version can do this. Only what depends on the version. */
    readonly supports: (feature: ServerFeature) => boolean;
    /**
     * A value as the server would receive it now: a round trip through the codec this
     * connection writes with, which may be chosen only when it is negotiated. A session keeps
     * its variables as this gives them, so `set`, a fork and a restore send what a binding of
     * the same value sends. Throws the codec's error for a value the codec cannot carry.
     */
    readonly copy: (value: unknown) => unknown;
    /**
     * What the transport holds of a session (`SessionView`), to read and to watch, or `undefined`
     * for one it does not know: a session it never attached, or one it detached. `changes` gives
     * the view now, then again after each change the transport made to what it holds. Required:
     * every transport keeps it, from the calls it carries (N03, ruling 4).
     */
    readonly session: (session: SessionId | undefined) => Subscribable<SessionView | undefined>;
    readonly status: Subscribable<ConnectionStatus>;
    /**
     * Completes once the first connection is ready, and fails if it cannot be made: what the
     * client's layer waits on when it starts `connected` (decision 23). Waiting again after it
     * completed completes at once.
     */
    readonly ready?: Effect.Effect<void, ReadyFailure>;
    /**
     * Asks the server's `/health` endpoint, with no credential, as 2.2.2's `health` does over
     * HTTP and WebSocket. A transport with no such endpoint, such as an embedded engine, leaves
     * it out, and the client asks with `ping`. After the transport closed it fails at once.
     */
    readonly health?: Effect.Effect<void, HealthFailure>;
    /**
     * Gives the transport the credentials provider of a session, or with `undefined` takes it
     * away. A restore after a reconnect asks it when the session's access token is no longer
     * valid (decision 24). The transport learns everything else a session holds from the calls it
     * carries: the namespace and database, the variables and the tokens.
     */
    readonly credentials?: (
        session: SessionId | undefined,
        provider: CredentialsProvider | undefined,
    ) => Effect.Effect<void>;
    /** Every restore of a session after a reconnect, and how it was authenticated. */
    readonly restores?: Stream.Stream<Restored>;
    /**
     * Each failure of an attempt to connect, as it happens: the failure behind a socket that
     * could not be made ready, which 2.2.2 gave as its `error` event (ruling 4). A transport that
     * makes no connection to lose leaves it out.
     */
    readonly failures?: Stream.Stream<ReadyFailure>;
}

export { type SessionLedger, sessionLedger } from "../internal/session-view.ts";

export class SurrealTransport extends Context.Service<SurrealTransport, TransportShape>()(
    "surrealdb/Transport",
) {}

// ---------------------------------------------------------------------------------------------
// The operations inside each capability
// ---------------------------------------------------------------------------------------------

/** The one list of capability names. */
export const capabilityNames = [
    "live",
    "sessions",
    "transactions",
    "streaming",
    "endpoints",
    "transfer",
] as const;
export type CapabilityName = (typeof capabilityNames)[number];

/** What every capability's value carries: which capability it is, and whose. */
export interface Granted<Name extends CapabilityName> {
    readonly capability: Name;
    /** The connection of the transport that granted it. */
    readonly connection: ConnectionId;
}

/** One live notification, as the server sends it. Decoded by the client. */
export interface LiveNotification {
    readonly action: "CREATE" | "UPDATE" | "DELETE";
    readonly record: unknown;
    readonly value: unknown;
}

/**
 * How many undelivered notifications a reader holds, and what it does when that many wait
 * (decision 13): `fail` ends the stream with `overflow` after what it holds, `sliding` drops the
 * oldest, `dropping` the newest.
 */
export interface LiveBuffer {
    readonly capacity: number;
    readonly strategy: "fail" | "sliding" | "dropping";
}

/** Live queries: the notifications of a query the client registered with `request`. */
export interface LiveShape extends Granted<"live"> {
    /**
     * The notifications for one query, staged until they are pulled. The stream fails with
     * `SurrealLiveClosedError` when the query is killed or its connection ends, after every
     * notification already received. The buffer is 1,024 notifications under `fail` unless the
     * caller chooses another.
     */
    readonly notifications: (
        id: LiveQueryId,
        buffer?: LiveBuffer,
    ) => Stream.Stream<LiveNotification, SurrealLiveClosedError>;
}

/** More than one session on a connection. */
export interface SessionsShape extends Granted<"sessions"> {
    /** A new session on the server. Its id is made from the server's answer. */
    readonly attach: Effect.Effect<SessionId, RequestFailure>;
    /**
     * A transport that owns the write deadline can withdraw an unsent attach,
     * report whether it was sent and detach a successful late reply itself.
     * Other transports can leave this out. The client watches their late answers.
     */
    readonly attachWithTimeout?: (
        limit: Duration.Input,
    ) => Effect.Effect<SessionId, RequestFailure>;
    readonly detach: (session: SessionId) => Effect.Effect<void, RequestFailure>;
}

/** How one `begin` is made: its deadline, in place of the transport's `requestTimeout`. */
export interface BeginOptions {
    readonly timeout?: Duration.Input;
}

/**
 * A `begin` that carries a check, made again in the turn it is about to be written, as a
 * `CheckedCall`'s is: a `begin` that waited for a connection may have outlived its session.
 */
export interface CheckedBeginOptions extends BeginOptions {
    readonly recheck: () => SurrealUsageError | undefined;
}

/**
 * Begins a transaction. One that carries a check can fail with the check's error too, unsent;
 * one that carries none cannot.
 */
export interface TransactionBegin {
    (
        session: SessionId | undefined,
        options: CheckedBeginOptions,
    ): Effect.Effect<
        TransactionId,
        RequestFailure | SurrealUnsupportedFeatureError | SurrealUsageError
    >;
    (
        session: SessionId | undefined,
        options?: BeginOptions,
    ): Effect.Effect<TransactionId, RequestFailure | SurrealUnsupportedFeatureError>;
}

/** Interactive transactions. Each needs a server of 3.0 or later, so each can fail with that. */
export interface TransactionsShape extends Granted<"transactions"> {
    readonly begin: TransactionBegin;
    readonly commit: (
        transaction: TransactionId,
        session: SessionId | undefined,
    ) => Effect.Effect<void, RequestFailure>;
    readonly cancel: (
        transaction: TransactionId,
        session: SessionId | undefined,
    ) => Effect.Effect<void, RequestFailure>;
}

/**
 * What a transport that has it says of a statement as it ends: the time it took, as the server
 * wrote it, and its kind, as the server named it. The WebSocket transport gives both; an embedded
 * engine gives neither.
 */
export interface StatementReport {
    readonly time?: string | undefined;
    readonly type?: string | undefined;
    /**
     * What the chunk's frames reported of the graph the statement walked, read into one trace by
     * the client, when `queryStream` was given `trace` and the frames reported any.
     */
    readonly trace?: QueryTrace;
}

/**
 * One chunk of a streamed call, in the order the server sends them: a batch of rows of one
 * statement, the whole value of a statement that is not streamed, the end of a statement, or a
 * statement's failure as the server's error for it. A transport may carry more on each chunk,
 * such as the time a statement took; the client reads only these.
 */
export type StreamChunk =
    | {
          readonly kind: "rows";
          readonly statement: number;
          readonly batch: number;
          readonly rows: ReadonlyArray<unknown>;
          readonly trace?: QueryTrace;
      }
    | ({
          readonly kind: "single";
          readonly statement: number;
          readonly batch: number;
          readonly value: unknown;
      } & StatementReport)
    | ({
          readonly kind: "finished";
          readonly statement: number;
          readonly batch: number;
      } & StatementReport)
    | {
          readonly kind: "failed";
          readonly statement: number;
          readonly batch: number;
          readonly error: ServerFailure;
      };

/**
 * One call, many frames. A call that carries a check is checked in the turn it is about to be
 * written, as a plain call is, and fails with the check's error, unsent; one that carries none
 * cannot fail with it.
 */
export interface StreamRequest {
    (
        call: CheckedCall,
    ): Stream.Stream<
        StreamChunk,
        RequestFailure | SurrealUnsupportedFeatureError | SurrealUsageError
    >;
    (call: Call): Stream.Stream<StreamChunk, RequestFailure | SurrealUnsupportedFeatureError>;
}

/** One call, many frames, pulled by the reader where the transport can be pulled. */
export interface StreamingShape extends Granted<"streaming"> {
    readonly stream: StreamRequest;
}

/**
 * What a request to an endpoint uploads: text, bytes, a `Blob`, or a stream of bytes read as it
 * is sent.
 */
export type EndpointBody = string | Uint8Array | Blob | ReadableStream<Uint8Array>;

/** How far an upload or a download has got: the bytes so far, against all of them when known. */
export interface TransferProgress {
    readonly loaded: number;
    readonly total?: number;
}

/**
 * Told each time more of an upload or a download has gone. Plain synchronous code: one that
 * throws is not called again, and does not fail the transfer.
 */
export type ProgressCallback = (progress: TransferProgress) => void;

/**
 * One request to an endpoint of the server beside `/rpc`, as 2.2.2's `fetchSurreal` makes it:
 * `/import`, `/export`, `/ml/export/<name>/<version>`, a custom `/api/...` route. The path is
 * taken from the address's base, the one `/rpc` sits under. The session's namespace, database and
 * token go with it as the `Surreal-NS`, `Surreal-DB` and `Authorization` headers, after the
 * request's own headers.
 *
 * It is admitted as a call is: its check is made again in the turn the request is sent, and it
 * fails with the check's error, unsent (decision 33).
 */
export interface EndpointRequest {
    readonly method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD" | "OPTIONS" | "TRACE";
    readonly path: `/${string}`;
    /** The query string's parameters, in order. */
    readonly search?: ReadonlyArray<readonly [string, string]>;
    readonly session?: SessionId;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: EndpointBody;
    /**
     * The deadline of the whole request, the upload and the read of the answer included, in
     * place of the transport's `requestTimeout`.
     */
    readonly timeout?: Duration.Input;
    readonly recheck: () => SurrealUsageError | undefined;
    /**
     * Every status is the endpoint's own answer: the server ran it before answering, so a 401 is
     * not a refused token and the request is never sent again. An API call sets it, as 2.2.2
     * passed an API call's every status (`isApiStatus`) and never resent one.
     */
    readonly ownAnswer?: true;
    /** Told how much of the body has been read by the transport as it uploads it. */
    readonly uploadProgress?: ProgressCallback;
    /** Told how much of the answer has been received, against its `Content-Length`. */
    readonly downloadProgress?: ProgressCallback;
}

/** The server's answer to an endpoint, read in full, whatever its status. */
export interface EndpointAnswer {
    readonly status: number;
    /** The answer's status text, when it gave one. */
    readonly statusText?: string;
    readonly contentType: string | null;
    /** Every header of the answer, by its name in lower case. A scripted answer may leave it out. */
    readonly headers?: Readonly<Record<string, string>>;
    readonly body: Uint8Array;
    /** What a progress callback of the request threw, when one did: it was not called again. */
    readonly progressThrew?: { readonly error: unknown };
}

/**
 * What a request to an endpoint can fail with: the transport closed before it was sent, a header
 * `fetch` refuses, it was sent and then lost or closed, or its deadline passed. A status is an answer, not a failure.
 */
export type EndpointFailure =
    | SurrealConnectionUnavailableError
    | SurrealEncodeError
    | SurrealEndpointTerminatedError
    | SurrealTimeoutError<true>
    | SurrealTimeoutError<false>
    | SurrealUsageError;

/**
 * The server's HTTP endpoints beside `/rpc`. The WebSocket and HTTP transports grant it, each
 * reaching the endpoints over HTTP at its own address; an embedded engine has no endpoint.
 */
export interface EndpointsShape extends Granted<"endpoints"> {
    readonly request: (request: EndpointRequest) => Effect.Effect<EndpointAnswer, EndpointFailure>;
    /**
     * The same request, its answer's body streamed as it arrives, for an answer too large to hold:
     * a status other than 200 fails it with `SurrealHttpError` and the server's text. The deadline
     * covers the wait for the answer's head; the body is read for as long as the reader pulls,
     * as 2.2.2 leaves a raw export's body unbounded. Ending the stream aborts the request, and the
     * transport's closing ends it.
     */
    readonly stream: (
        request: EndpointRequest,
    ) => Stream.Stream<Uint8Array, EndpointFailure | SurrealHttpError>;
}

/**
 * An import or an export handed to an engine: the check made again when it is handed over, which
 * refuses it unhanded (decision 33), and its one deadline (decision 19).
 */
export interface EngineTransferRequest {
    readonly recheck: () => SurrealUsageError | undefined;
    readonly timeout: Duration.Input;
}

/**
 * What an engine's import or export can fail with: the engine closed before it was handed over,
 * the check refused it, its deadline passed, or the engine refused it with the server's error.
 */
export type EngineTransferFailure =
    | SurrealConnectionUnavailableError
    | SurrealTimeoutError<true>
    | SurrealTimeoutError<false>
    | SurrealUsageError
    | ServerFailure;

/**
 * How a transport carries an import and an export of SurrealQL: the WebSocket and HTTP transports
 * through the server's `/import` and `/export` endpoints, and an embedded engine through its own
 * `import` and `export`, as 2.2.2 carried them.
 */
export type TransferRoute =
    | { readonly kind: "endpoints"; readonly endpoints: EndpointsShape }
    | {
          readonly kind: "engine";
          /** Runs SurrealQL text as an import, on the engine's own session. */
          readonly import: (
              text: string,
              request: EngineTransferRequest,
          ) => Effect.Effect<void, EngineTransferFailure>;
          /** The database as SurrealQL text; `options` is the CBOR of the export's options. */
          readonly export: (
              options: Uint8Array,
              request: EngineTransferRequest,
          ) => Effect.Effect<string, EngineTransferFailure>;
      };

/**
 * An import and an export of SurrealQL. Every transport that can carry them grants it: the
 * WebSocket and HTTP transports over their endpoints, and an embedded engine through its own
 * functions. A model export needs the endpoints themselves, `Capability.Endpoints`.
 */
export interface TransferShape extends Granted<"transfer"> {
    readonly via: TransferRoute;
}

// ---------------------------------------------------------------------------------------------
// The layers. Each provides exactly its capabilities, fails with exactly its errors and needs
// exactly its requirements; `typecheck/transport/transport.ts` asserts all three with equality.
// A transport lane checks its implementation against these with `Channels`, before it is widened
// to the published signature.
// ---------------------------------------------------------------------------------------------

/** The three channels of a layer, for an equality test. */
export type Channels<L extends Layer.Any> = readonly [
    Layer.Success<L>,
    Layer.Error<L>,
    Layer.Services<L>,
];

/** The capabilities of an embedded engine, named one by one: a capability added later is not. */
export type EngineCapabilities =
    | Capability.Live
    | Capability.Sessions
    | Capability.Transactions
    | Capability.Streaming
    | Capability.Transfer;

/** The WebSocket transport: every capability. Startup failures belong to the client's layer. */
export type WebSocketTransportLayer = Layer.Layer<SurrealTransport | Capability.All>;
/** The HTTP transport: none of the four capabilities of a connection, and the endpoints. */
export type HttpTransportLayer = Layer.Layer<
    SurrealTransport | Capability.Endpoints | Capability.Transfer
>;
/** An embedded engine: its capabilities, and a failure to start the engine. */
export type EngineTransportLayer = Layer.Layer<
    SurrealTransport | EngineCapabilities,
    SurrealConnectError
>;

/** The storage an embedded engine opens. */
export type EngineStorage = "memory" | `indxdb://${string}` | `surrealkv://${string}`;

/** What `WebSocketTransport` offers. */
export interface WebSocketTransportShape {
    readonly layer: (url: WebSocketUrl, options?: WebSocketOptions) => WebSocketTransportLayer;
}
/** What `HttpTransport` offers. HTTP has no reconnect schedule, so its options have none. */
export interface HttpTransportShape {
    readonly layer: (url: HttpUrl, options?: HttpOptions) => HttpTransportLayer;
}
/** What `WasmEngine` offers, from `@surrealdb/wasm`. `@surrealdb/node` has `layer` alike. */
export interface EngineShape {
    readonly layerLocal: (options: { readonly storage: EngineStorage }) => EngineTransportLayer;
    readonly layerWorker: (options: { readonly storage: EngineStorage }) => EngineTransportLayer;
}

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
 * This file declares types and the one value they need, `connection`. The transports are the
 * `transport` and `engines` lanes'.
 */
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type * as Stream from "effect/Stream";
import type { AccessToken, LiveQueryId, RefreshToken, SessionId, TransactionId } from "../Brand.ts";
import type * as Capability from "../Capability.ts";
import type {
    RpcMethod,
    ServerFailure,
    ServerFeature,
    SurrealAuthResolverError,
    SurrealCallTerminatedError,
    SurrealConnectError,
    SurrealConnectionUnavailableError,
    SurrealHttpError,
    SurrealLiveClosedError,
    SurrealTimeoutError,
    SurrealUnsupportedFeatureError,
    SurrealUnsupportedVersionError,
    SurrealUsageError,
    TransportFailure,
} from "../errors.ts";
import type { Credentials } from "../Session.ts";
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
export type CredentialsProvider = Effect.Effect<Credentials, SurrealAuthResolverError>;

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
}

export class SurrealTransport extends Context.Service<SurrealTransport, TransportShape>()(
    "surrealdb/Transport",
) {}

// ---------------------------------------------------------------------------------------------
// The operations inside each capability
// ---------------------------------------------------------------------------------------------

/** The one list of capability names. */
export const capabilityNames = ["live", "sessions", "transactions", "streaming"] as const;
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
      }
    | {
          readonly kind: "single";
          readonly statement: number;
          readonly batch: number;
          readonly value: unknown;
      }
    | { readonly kind: "finished"; readonly statement: number; readonly batch: number }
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
    | Capability.Streaming;

/** The WebSocket transport: every capability. Startup failures belong to the client's layer. */
export type WebSocketTransportLayer = Layer.Layer<SurrealTransport | Capability.All>;
/** The HTTP transport: none of the four capabilities. */
export type HttpTransportLayer = Layer.Layer<SurrealTransport>;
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

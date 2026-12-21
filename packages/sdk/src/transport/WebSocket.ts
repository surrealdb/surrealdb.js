/**
 * The WebSocket transport: the connection of `@surrealdb/connection`, its synchronous section, the
 * socket adapter, the supervisor that dials, shakes hands, waits for the socket to end and dials
 * again, and the layer that provides it with every capability (decisions 15 to 24, 30 and 34).
 *
 * The connection is made by `withConnection`: one synchronous whole that frames every request,
 * reads every frame, routes the answers, the frames of streamed queries and live notifications,
 * and keeps the heartbeat, all from one `step`. The transport does the I/O it asks for and nothing
 * else: it hands bytes to the socket, gives it what the socket gave back, and wakes it when it
 * asks to be woken. So the transport holds no wire, router or heartbeat of its own.
 *
 * One connection is one scope. Everything it runs is forked through a `FiberHandle` or into a
 * scope that the connection's scope owns, so nothing outlives it (decision 22, `v3/TYPES.md`
 * technique 14). Each connection attempt has a scope of its own: the socket and its listeners
 * live in it and end with it.
 *
 * The loop, for each attempt: dial through the subprotocol ladder; `socket-opened`; the handshake
 * (version, then the restore of every session the transport knows, decision 24);
 * `handshake-done`, which releases the calls that waited; the wait for the socket to end;
 * `socket-closed`. A failed attempt is tried again by the reconnect `Schedule`. When the schedule
 * gives up, the connection is shut down with `reconnect-exhausted` and every waiting call fails.
 *
 * A live notification is staged by the connection until its query has a reader, and moved from
 * there into each reader's private bounded queue in the turn the connection says it is ready. A
 * chunk of a streamed query goes into the private bounded queue of its reader; a reader that stops
 * before the last frame withdraws its call, which the connection cancels with `query_cancel` on
 * that socket and no other (decision 20).
 *
 * Every user call runs in a span of its own (`internal/rpc-span.ts`), which any `Tracer` reads.
 *
 * Starting (decision 23): `open` returns at once and calls wait; `ready` completes once the first
 * connection is ready, and fails if the schedule gives up first or the server's version is out of
 * range, which is not retried. `connect` is `open` followed by `ready`.
 */
import {
    bufferPolicy,
    type CallId,
    type Cancellation,
    type Chunk,
    type Codecs,
    type Compensate,
    type Connection,
    type ConnectionCommand,
    type ConnectionIgnored,
    type ConnectionInput,
    DEFAULT_CAPACITY,
    defaultHeartbeat,
    defaultStaging,
    dialectOf,
    type Generation,
    type HandshakeStep,
    type HeartbeatConfig,
    heartbeatConfig,
    type Instant,
    instantOf,
    type Passed,
    STREAM_METHOD,
    type Write,
    withConnection,
} from "@surrealdb/connection";
import * as Sqon from "@surrealdb/sqon";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { LiveQueryId, SessionId, TransactionId } from "../Brand.ts";
import * as Capability from "../Capability.ts";
import {
    type ServerFailure,
    type ServerFeature,
    SurrealCallTerminatedError,
    SurrealConnectError,
    SurrealConnectionUnavailableError,
    SurrealLiveClosedError,
    SurrealProtocolError,
    SurrealTimeoutError,
    SurrealUnsupportedFeatureError,
    SurrealUnsupportedVersionError,
    type SurrealUsageError,
} from "../errors.ts";
import {
    type BatchCall,
    type BatchTransport,
    batchCheck,
    batchVersion,
} from "../internal/batch.ts";
import {
    awaitEnding,
    type CallError,
    type HandshakeCallError,
    type Held,
    handshakeCall,
    makeCalls,
    type Recheck,
    type RpcRequest,
    refusal,
    userCall,
    type Withheld,
} from "../internal/calls.ts";
import {
    type RenewalSite,
    renewingEndpoint,
    renewingStream,
    renewOnce,
} from "../internal/endpoint-renewal.ts";
import { askEndpoint, type EndpointSite, streamEndpoint } from "../internal/endpoints.ts";
import { askHealth, type Fetch } from "../internal/health.ts";
import { endpointOf, httpUrlOf, webSocketRpcOf } from "../internal/http.ts";
import { initialLadder } from "../internal/protocols.ts";
import { rpcSpanAttributes, rpcSpanName, traced } from "../internal/rpc-span.ts";
import { make as makeSection, type Sent, type Sink } from "../internal/section.ts";
import { fromReport } from "../internal/server-report.ts";
import { watchedLedger } from "../internal/session-view.ts";
import {
    authenticateParams,
    callerAuthenticates,
    copyThrough,
    type Delivered,
    type Ledger,
    type Provider,
    providedCall,
    type RestoreCall,
    refreshParams,
    type SessionKey,
    type Tokens,
    tokensOf,
} from "../internal/sessions.ts";
import { type Dial, dial, globalDial, type LadderState, type Socket } from "../internal/socket.ts";
import { EXPIRY_MARGIN } from "../internal/tokens.ts";
import {
    isVersionSupported,
    MAXIMUM_VERSION,
    MINIMUM_VERSION,
    supports,
} from "../internal/version.ts";
import { CurrentRequestTimeout, limitOf } from "../RequestTimeout.ts";
import type { WebSocketUrl } from "../Url.ts";
import {
    type BeginOptions,
    type Call,
    type CheckedBeginOptions,
    type CheckedCall,
    type ConnectionStatus,
    connection,
    type DroppedRestore,
    type EndpointAnswer,
    type EndpointFailure,
    type EndpointRequest,
    type EndpointsShape,
    type HealthFailure,
    type LiveBuffer,
    type LiveNotification,
    type LiveShape,
    type ReadyFailure,
    type RequestFailure,
    type Restored,
    type RestoredAuthentication,
    type RestoreRefusal,
    type SessionsShape,
    type StreamingShape,
    type Subscribable,
    SurrealTransport,
    type TransactionsShape,
    type TransportShape,
    type WebSocketTransportLayer,
    type WebSocketTransportShape,
} from "./Transport.ts";

/** The heartbeat of a socket: a ping every `interval`, each answered within `timeout`. */
export interface HeartbeatOptions {
    /** The time between pings. Zero turns the heartbeat off. 2.2.2's default: 30 seconds. */
    readonly interval: Duration.Input;
    /** How long a ping waits for its answer before the socket is taken as dead. 10 seconds. */
    readonly timeout: Duration.Input;
}

/**
 * The health check over WebSocket: `GET /health` beside the socket's address, with `http` for
 * `ws` and `https` for `wss`, as 2.2.2 asks it. It is the one request not made on the socket.
 */
export interface HealthOptions {
    /** The `fetch` that asks it. The global one by default. */
    readonly fetch?: Fetch;
}

export interface WebSocketOptions {
    /** Makes a socket. The global `WebSocket` by default. */
    readonly dial?: Dial;
    /** How the health check asks the server's `/health` endpoint. */
    readonly health?: HealthOptions;
    /**
     * How the server's other endpoints beside `/rpc`, such as `/import`, are asked over HTTP at
     * the socket's address. The health check's `fetch`, or the global one, by default.
     */
    readonly endpoints?: HealthOptions;
    /**
     * The codecs. `cbor`, and `cbor.2` when given, both by default. A `shaped` codec is offered
     * to the server first when it is given, as 2.2.2's `shaped` option does.
     */
    readonly codecs?: Codecs;
    /**
     * How long to wait between attempts, and when to give up. 2.2.2's default, `defaultReconnect`:
     * from two seconds, doubling, ±10 %, at most twenty, never giving up. Its input is the last
     * attempt's failure, or `undefined` for the first wait after a socket that was ready dropped,
     * so a schedule can decide by it (`Schedule.while`); one that needs any other input does
     * not compile.
     */
    readonly reconnect?: ReconnectSchedule;
    /**
     * Write a call again on the next socket when the socket it was written to dropped before its
     * answer. `false` by default: it fails with `SurrealCallTerminatedError` (decision 17). With
     * `true`, the call waits for the reconnect, behind the restore of its session, and is written
     * again in its order, so the server may carry it out twice. These still fail: a call of a
     * transaction, one that attaches or detaches a session, a live query's registration, and a
     * streamed query, since what they made ended with the socket; and a sign-in, sign-up,
     * `authenticate`, `refresh`, `invalidate` or `revoke`, since the restore authenticates the
     * session from what it last had. One that is written again and is then withheld, or cannot be
     * framed for the new socket, also fails with `SurrealCallTerminatedError`.
     */
    readonly resendPending?: boolean;
    /**
     * The heartbeat. 2.2.2's default: a ping every 30 seconds, answered within 10. A length that
     * is not one, or a timeout of zero, fails `ready` at once.
     */
    readonly heartbeat?: HeartbeatOptions;
    /** How long one call of the handshake may take. No limit by default, as in 2.2.2. */
    readonly handshakeTimeout?: Duration.Input;
    /** How long a call may take, the wait for a connection included. No limit by default. */
    readonly requestTimeout?: Duration.Input;
    /**
     * How long before its expiry a session's access token is no longer given back by a restore:
     * 2.2.2's `expiryMargin`, 60 seconds by default.
     */
    readonly expiryMargin?: Duration.Input;
    /** A restore leaves every session unauthenticated: 2.2.2's `invalidateOnExpiry`. */
    readonly invalidateOnExpiry?: boolean;
    /** Whether to refuse a server outside the supported versions. Yes by default. */
    readonly checkVersion?: boolean;
    /**
     * How many chunks of a streamed query its reader may fall behind by. A socket cannot be told
     * to wait, so a reader that falls further behind loses its stream: the query is cancelled on
     * the server and the stream fails with `broken-stream`. 1,024 by default.
     */
    readonly streamBuffer?: number;
}

/**
 * One chunk of a streamed query, as the WebSocket transport's `Capability.Streaming` gives it:
 * the connection's chunk, with the error of a failed statement read into its tagged error.
 */
export type StreamChunk =
    | Exclude<Chunk, { readonly kind: "failed" }>
    | {
          readonly kind: "failed";
          readonly statement: number;
          readonly batch: number;
          readonly time: string | undefined;
          readonly error: ServerFailure;
      };

/** What a stream's reader can fail with. */
export type StreamError = CallError | SurrealUnsupportedFeatureError;

/** How one call is made. */
export interface RequestOptions<W> {
    readonly timeout?: Duration.Input;
    /** A check made again in the turn the call is about to be written. */
    readonly recheck?: Recheck<W>;
    /**
     * The clean-up of what the call makes on the server, sent once when the call was written,
     * withdrawn at its deadline, and answered after all (`Compensate`). The caller still fails
     * with the timeout it got.
     */
    readonly compensate?: Compensate;
}

/** One WebSocket connection. Nothing here outlives the scope it was made in. */
export interface WebSocketConnection {
    /**
     * One call. It waits for a connection that is ready, and is written once at most, or once on
     * each socket with `resendPending`. With a `recheck`, it fails with the check's error, unsent,
     * when the check fails as it is about to be written.
     */
    readonly request: <W = never>(
        request: RpcRequest,
        options?: RequestOptions<W>,
    ) => Effect.Effect<unknown, CallError | W>;
    /** The connection's state, to read and to watch. */
    readonly status: Subscribable<ConnectionStatus>;
    /** What the server's version allows. `false` until a version is known. */
    readonly supports: (feature: ServerFeature) => boolean;
    /** A value through the codec of the socket's subprotocol, or `cbor` before one is open. */
    readonly copy: (value: unknown) => unknown;
    /** What the ledger holds of a session now (N03). */
    readonly session: TransportShape["session"];
    /** The server's version, once a socket has reported it. */
    readonly version: () => string | undefined;
    /** Completes once the first connection is ready; fails when it cannot be made. */
    readonly ready: Effect.Effect<void, ReadyFailure>;
    /** The notifications of a live query registered on the socket open now. */
    readonly notifications: (
        id: LiveQueryId,
        buffer?: LiveBuffer,
    ) => Stream.Stream<LiveNotification, SurrealLiveClosedError>;
    /** One query, streamed: its chunks as the server sends them. */
    readonly stream: <W = never>(
        request: RpcRequest,
        options?: RequestOptions<W>,
    ) => Stream.Stream<StreamChunk, StreamError | W>;
    /** Sets or removes the credentials provider of a session, for the restore. */
    readonly credentials: (
        session: SessionKey,
        provider: Provider | undefined,
    ) => Effect.Effect<void>;
    /** Every restore of a session after a reconnect. */
    readonly restores: Stream.Stream<Restored>;
    /** Each failure of an attempt to connect (ruling 4). */
    readonly failures: Stream.Stream<ReadyFailure>;
    /** Asks the server's `/health` endpoint over HTTP, with no credential. */
    readonly health: Effect.Effect<void, HealthFailure>;
    /** Asks one of the server's endpoints beside `/rpc` over HTTP, as the session. */
    readonly endpoint: (request: EndpointRequest) => Effect.Effect<EndpointAnswer, EndpointFailure>;
    /** The same, its answer's body streamed. */
    readonly endpointStream: EndpointsShape["stream"];
}

/**
 * A reconnect schedule: its input is the last attempt's failure, or `undefined` for the first
 * wait after a socket that was ready dropped. It needs nothing from the context.
 */
export type ReconnectSchedule = Schedule.Schedule<unknown, ReadyFailure | undefined>;

/** 2.2.2's longest wait between attempts, jitter included (`internal/reconnect.ts:18`). */
const RECONNECT_DELAY_MAX = 20_000;
/** 2.2.2's jitter: each wait is moved by up to a tenth either way (`internal/reconnect.ts:19`). */
const RECONNECT_JITTER = 0.1;

/**
 * 2.2.2's reconnect schedule (`internal/reconnect.ts:12-20`, `internal/backoff.ts:9-19`): the
 * wait before attempt n, counted from 1, is 1 s × 2ⁿ, moved by up to ±10 %, and then capped at
 * twenty seconds, so the jitter never takes a wait past the cap. It never gives up.
 */
// It reads no input, so it takes any: it is a `ReconnectSchedule` and fits wherever one is asked.
export const defaultReconnect: Schedule.Schedule<unknown, unknown> = Schedule.exponential(
    Duration.seconds(2),
    2,
).pipe(
    Schedule.modifyDelay(({ duration }) =>
        Effect.map(Random.nextBetween(1 - RECONNECT_JITTER, 1 + RECONNECT_JITTER), (factor) =>
            Duration.millis(Math.min(Duration.toMillis(duration) * factor, RECONNECT_DELAY_MAX)),
        ),
    ),
);

const defaultCodecs: Codecs = {
    cbor: new Sqon.CborCodec({}),
    cbor2: new Sqon.CborCodec({ version: 2 }),
};

/** Milliseconds of a length of time, or nothing when it is not one. */
const millisOf = (input: Duration.Input): number | undefined =>
    Option.getOrUndefined(Option.map(Duration.fromInput(input), Duration.toMillis));

/**
 * The connection's heartbeat from the options: 2.2.2's when none is given, and nothing when the
 * options are not lengths of time the heartbeat can keep.
 */
const heartbeatOf = (options: HeartbeatOptions | undefined): HeartbeatConfig | undefined => {
    if (options === undefined) return defaultHeartbeat();
    const interval = millisOf(options.interval);
    const timeout = millisOf(options.timeout);
    return interval === undefined || timeout === undefined
        ? undefined
        : heartbeatConfig(interval, timeout);
};

/** What one attempt can fail with before it is narrowed to a failure of the connection. */
type AttemptFailure = ReadyFailure | HandshakeCallError;

/** A failure that is not retried: the server will not change its version on a retry. */
const isFatal = (error: ReadyFailure): boolean => error._tag === "SurrealUnsupportedVersionError";

/** A positive whole number, or the default. */
const capacityOf = (value: number | undefined): number =>
    value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_CAPACITY;

/** The socket that is open now, with the generation the connection gave it. */
interface Current<Owner> {
    readonly generation: Generation<Owner>;
    readonly socket: Socket;
}

/** One reader of a live query: its private bounded queue and what it does when full. */
interface LiveReader {
    readonly queue: Queue.Queue<LiveNotification, SurrealLiveClosedError>;
    readonly strategy: LiveBuffer["strategy"];
}

/** The readers of one live query, on the socket that registered it. */
interface LiveReaders<Owner> {
    readonly generation: Generation<Owner>;
    readonly readers: Set<LiveReader>;
}

/** What a session is owed of a handshake that has not yet been reported (`owed`). */
interface Owed {
    readonly dropped: Array<DroppedRestore>;
    tokens: Tokens | undefined;
}

/** The reader of one streamed query: its private bounded queue. */
interface StreamReader {
    /** Offers one chunk to the reader's queue: `false` when the queue is full. */
    readonly offer: (chunk: StreamChunk) => boolean;
    /** Fails the reader's queue with the stream's error, after what it holds. */
    readonly fail: (error: StreamError) => void;
}

/** The chunk a reader is given, with a failed statement's error read into its tagged error. */
const chunkOf = (chunk: Chunk): StreamChunk =>
    chunk.kind === "failed"
        ? {
              kind: "failed",
              statement: chunk.statement,
              batch: chunk.batch,
              time: chunk.time,
              error: fromReport(chunk.error, { statement: chunk.statement }),
          }
        : chunk;

/**
 * How a handshake call's failure is taken: the server's refusal, which says this way did not
 * work, or `undefined` when the attempt itself failed. The switch is over every tag of the union,
 * and the default states what falls through: a tag added to the union that is not a server's
 * failure does not compile until it is placed.
 */
const refusalOf = (error: HandshakeCallError): ServerFailure | undefined => {
    switch (error._tag) {
        case "SurrealConnectError":
        case "SurrealCallTerminatedError":
        case "SurrealConnectionUnavailableError":
        case "SurrealTimeoutError":
        case "SurrealEncodeError":
        case "SurrealProtocolError":
            return undefined;
        default:
            error satisfies ServerFailure;
            return error;
    }
};

/** How a socket the connection closed is ended, by the connection's reason. */
const endOf = (
    reason: Extract<ConnectionCommand, { readonly kind: "close-socket" }>["reason"],
    sendFailure: unknown,
): Parameters<Socket["end"]>[0] => {
    switch (reason) {
        case "send-failed":
            return { kind: "send-failed", cause: sendFailure };
        case "pong-timeout":
            return { kind: "pong-missing" };
        case "ping-failed":
            return { kind: "ping-failed" };
        case "shutdown":
            return { kind: "released" };
    }
};

/**
 * Opens the connection, and keeps it until the scope closes. It returns at once; calls wait for a
 * connection that is ready. Closing the scope stops the supervisor and the socket first, then
 * shuts the connection down: a written call fails with `SurrealCallTerminatedError`, a waiting
 * one with `SurrealConnectionUnavailableError`, and a call made after it fails at once.
 */
export const open = (
    url: WebSocketUrl,
    options: WebSocketOptions = {},
): Effect.Effect<WebSocketConnection, never, Scope.Scope> =>
    // The connection is made when the effect runs, so building a layer twice makes two. Its owner
    // is named only inside this callback, so no id, generation, write or evidence of this
    // connection can reach another, or outlive the connection's own code.
    Effect.suspend(() => {
        const heartbeat = heartbeatOf(options.heartbeat);
        return withConnection(
            {
                codecs: options.codecs ?? defaultCodecs,
                values: Sqon,
                heartbeat: heartbeat ?? defaultHeartbeat(),
                resendPending: options.resendPending === true,
            },
            <Owner>(made: Connection<Owner>) =>
                // An address without `/rpc` names its `/rpc` endpoint, as in 2.2.2 (ruling 10).
                openWith(made, webSocketRpcOf(url), options, heartbeat !== undefined),
        );
    });

/** Opens the connection and waits until it is ready (decision 23's default). */
export const connect = (
    url: WebSocketUrl,
    options: WebSocketOptions = {},
): Effect.Effect<WebSocketConnection, ReadyFailure, Scope.Scope> =>
    Effect.tap(open(url, options), (opened) => opened.ready);

const openWith = <Owner>(
    made: Connection<Owner>,
    url: WebSocketUrl,
    options: WebSocketOptions,
    configured: boolean,
): Effect.Effect<WebSocketConnection, never, Scope.Scope> =>
    Effect.gen(function* () {
        const make = options.dial ?? globalDial;
        const codecs = options.codecs ?? defaultCodecs;
        const formats = { cbor2: codecs.cbor2 !== undefined, shaped: codecs.shaped !== undefined };
        const schedule = options.reconnect ?? defaultReconnect;
        const checkVersion = options.checkVersion ?? true;
        const streamBuffer = capacityOf(options.streamBuffer);
        const renewal = {
            margin:
                options.expiryMargin === undefined
                    ? EXPIRY_MARGIN
                    : Duration.toMillis(options.expiryMargin) / 1000,
            invalidate: options.invalidateOnExpiry === true,
        };

        // The clock is read in the synchronous section, which cannot run an Effect. It is the
        // clock of the fiber that opened the connection, the test clock under a test.
        const clock = yield* Clock.Clock;
        const started0 = instantOf(clock.currentTimeMillisUnsafe());
        if (started0 === undefined) return yield* Effect.die("the clock is not at a finite time");
        let lastInstant: Instant = started0;
        const now = (): Instant => {
            lastInstant = instantOf(clock.currentTimeMillisUnsafe()) ?? lastInstant;
            return lastInstant;
        };

        const status = yield* SubscriptionRef.make<ConnectionStatus>("connecting");
        const restored = yield* PubSub.unbounded<Restored>();
        // The last failure is replayed to a reader that subscribes after it: the client reads it
        // once its layer is built, after the first attempt may have failed.
        const failed = yield* PubSub.unbounded<ReadyFailure>({ replay: 1 });
        const started = Deferred.makeUnsafe<void, ReadyFailure>();
        /** Done when the connection is shut down: what ends a health check in flight. */
        const shut = Deferred.makeUnsafe<void>();
        const ladder: LadderState = { ladder: initialLadder };
        let inUse = codecs.cbor;
        const copy = (value: unknown): unknown => copyThrough(inUse)(value);
        const watched = yield* watchedLedger(copy);
        const ledger: Ledger = watched.ledger;
        /**
         * What a handshake told the ledger and the client has not yet been told: each restore
         * call the server refused, which the ledger no longer restores, and the tokens a restore
         * was given. The ledger learns them at once, but a report is published only when a
         * handshake finishes; one lost later in the same handshake would lose them (B-R08). So
         * they are owed here, carried into the next report of their session, and let go of only
         * once that report is published.
         */
        const owed = new Map<SessionKey, Owed>();
        const oweTo = (session: SessionKey): Owed => {
            const found = owed.get(session);
            if (found !== undefined) return found;
            const made: Owed = { dropped: [], tokens: undefined };
            owed.set(session, made);
            return made;
        };
        /** The time the connection asked to be woken at, one at a time. */
        const wakes = yield* Queue.make<Instant>({ capacity: 1, strategy: "sliding" });
        let current: Current<Owner> | undefined;
        let version: string | undefined;
        let closing = false;
        /** Why the last `send` threw, for the `close-socket` the connection answers it with. */
        let sendFailure: unknown;

        const calls = makeCalls<Owner>();
        const liveReaders = new Map<LiveQueryId, LiveReaders<Owner>>();
        const streamReaders = new Map<CallId<Owner>, StreamReader>();

        const socketOf = (generation: Generation<Owner>): Current<Owner> | undefined =>
            current !== undefined && current.generation === generation ? current : undefined;

        // ---- Live notifications: the connection's router, then each reader's queue.

        const endLiveReader = (reader: LiveReader, error: SurrealLiveClosedError): void => {
            Queue.failCauseUnsafe(reader.queue, Cause.fail(error));
        };

        /** Moves what the connection holds for `id` into its readers' queues, in this turn. */
        const drainLive = (generation: Generation<Owner>, id: LiveQueryId): void => {
            const entry = liveReaders.get(id);
            if (entry === undefined || entry.generation !== generation) return;
            for (;;) {
                const pull = section.pull(generation, id);
                if (pull.kind === "unknown") return;
                if (pull.dropped > 0) {
                    // Staging lost events of this query before it had a reader. A reader that
                    // chose to lose nothing is told.
                    for (const reader of entry.readers) {
                        if (reader.strategy !== "fail") continue;
                        entry.readers.delete(reader);
                        endLiveReader(
                            reader,
                            new SurrealLiveClosedError({ reason: "overflow", cause: pull.dropped }),
                        );
                    }
                }
                if (pull.kind === "empty") return;
                if (pull.kind === "end") {
                    liveReaders.delete(id);
                    const error = new SurrealLiveClosedError({
                        reason: pull.reason,
                        cause: undefined,
                    });
                    for (const reader of entry.readers) endLiveReader(reader, error);
                    return;
                }
                for (const event of pull.events) {
                    const notification: LiveNotification = {
                        action: event.action,
                        record: event.record,
                        value: event.value,
                    };
                    for (const reader of entry.readers) {
                        // A full sliding queue drops its oldest, a full dropping one the new
                        // event, as the caller chose. A full one of `fail` refuses it, and its
                        // reader ends with `overflow` after what it holds.
                        if (Queue.offerUnsafe(reader.queue, notification)) continue;
                        if (reader.strategy !== "fail") continue;
                        entry.readers.delete(reader);
                        endLiveReader(
                            reader,
                            new SurrealLiveClosedError({ reason: "overflow", cause: undefined }),
                        );
                    }
                }
            }
        };

        const notifications = (
            id: LiveQueryId,
            buffer?: LiveBuffer,
        ): Stream.Stream<LiveNotification, SurrealLiveClosedError> =>
            Stream.unwrap(
                Effect.gen(function* () {
                    const capacity = capacityOf(buffer?.capacity);
                    const strategy = buffer?.strategy ?? "fail";
                    const queue = yield* Queue.make<LiveNotification, SurrealLiveClosedError>({
                        capacity,
                        strategy: strategy === "fail" ? "suspend" : strategy,
                    });
                    const reader: LiveReader = { queue, strategy };
                    yield* Effect.acquireRelease(
                        Effect.sync(() => subscribe(id, reader, capacity)),
                        (entry) => Effect.sync(() => unsubscribe(id, reader, entry)),
                    );
                    return Stream.fromQueue(queue);
                }),
            );

        /** Adds a reader to the query on the socket open now, or ends it when there is none. */
        const subscribe = (
            id: LiveQueryId,
            reader: LiveReader,
            capacity: number,
        ): LiveReaders<Owner> | undefined => {
            const open = current;
            if (open === undefined) {
                endLiveReader(
                    reader,
                    new SurrealLiveClosedError({ reason: "disconnected", cause: undefined }),
                );
                return undefined;
            }
            const known = liveReaders.get(id);
            if (known !== undefined && known.generation === open.generation) {
                known.readers.add(reader);
                return known;
            }
            const entry: LiveReaders<Owner> = {
                generation: open.generation,
                readers: new Set([reader]),
            };
            liveReaders.set(id, entry);
            // The connection's own buffer is drained in the turn it signals, so it never holds
            // more than one turn's events: its bound is never what loses one.
            section.input({
                kind: "live-subscribe",
                generation: open.generation,
                id,
                policy:
                    bufferPolicy(Math.max(capacity, DEFAULT_CAPACITY), "sliding") ??
                    defaultStaging(),
            });
            return liveReaders.get(id) === entry ? entry : undefined;
        };

        const unsubscribe = (
            id: LiveQueryId,
            reader: LiveReader,
            entry: LiveReaders<Owner> | undefined,
        ): void => {
            if (entry === undefined) return;
            entry.readers.delete(reader);
            if (entry.readers.size > 0 || liveReaders.get(id) !== entry) return;
            liveReaders.delete(id);
            section.input({ kind: "live-leave", generation: entry.generation, id });
        };

        /** A reader the connection would not subscribe ends at once. */
        const refusedSubscription = (id: LiveQueryId, why: ConnectionIgnored): void => {
            const entry = liveReaders.get(id);
            if (entry === undefined) return;
            liveReaders.delete(id);
            const error = new SurrealLiveClosedError({ reason: "disconnected", cause: why });
            for (const reader of entry.readers) endLiveReader(reader, error);
        };

        // ---- Streamed queries: the connection's chunks, then the reader's queue.

        const stream = <W = never>(
            request: RpcRequest,
            streamOptions: RequestOptions<W> = {},
        ): Stream.Stream<StreamChunk, StreamError | W> =>
            Stream.unwrap(
                Effect.gen(function* () {
                    const recheck = streamOptions.recheck;
                    const deadline = streamOptions.timeout ?? options.requestTimeout;
                    // Set once the call is withdrawn, by the reader's stop or by the deadline.
                    let withdrawn: Cancellation<Owner> | undefined;
                    const withdraw = (made: Held<Owner>): Cancellation<Owner> => {
                        if (withdrawn !== undefined) return withdrawn;
                        streamReaders.delete(made.id);
                        withdrawn = calls.withdraw(made, section.cancel);
                        return withdrawn;
                    };
                    // The check is made in the turn the call is about to be written, as a plain
                    // call's is: what it refused with is what the stream fails with, unsent.
                    let refusedBy: W | undefined;
                    const mayWrite =
                        recheck === undefined
                            ? undefined
                            : (): boolean => {
                                  refusedBy = recheck();
                                  return refusedBy === undefined;
                              };
                    const known = version;
                    if (known !== undefined && !supports(known, "query-streaming")) {
                        return Stream.fail(unstreamable(known));
                    }
                    const queue = yield* Queue.bounded<StreamChunk, StreamError | W | Cause.Done>(
                        streamBuffer,
                    );
                    const reader: StreamReader = {
                        offer: (chunk) => Queue.offerUnsafe(queue, chunk),
                        fail: (error) => {
                            Queue.failCauseUnsafe(queue, Cause.fail(error));
                        },
                    };
                    const admitted = yield* Effect.acquireRelease(
                        Effect.sync(() =>
                            calls.admit(
                                (registered) =>
                                    section.register(
                                        "user",
                                        request,
                                        {
                                            stream: {
                                                requested: true,
                                                inTransaction: request.txn !== undefined,
                                                configured: true,
                                            },
                                        },
                                        // Filed before anything is sent: a socket may answer from
                                        // inside `send`.
                                        (id) => {
                                            streamReaders.set(id, reader);
                                            registered(id);
                                        },
                                    ),
                                mayWrite,
                            ),
                        ),
                        (made) =>
                            Effect.sync(() => {
                                if (!("id" in made)) return;
                                // The reader stopped. A stream still running is cancelled on its
                                // socket by the connection; the call is withdrawn.
                                withdraw(made);
                            }),
                    );
                    if (!("id" in admitted)) return Stream.fromEffect(refusal(admitted));
                    // The call's ending ends the reader: after the last chunk when it succeeded,
                    // with its error otherwise. Chunks are offered in the turn they come, so every
                    // one of them is in the queue before its end.
                    const ending = awaitEnding(
                        admitted,
                        STREAM_METHOD,
                        (reason: Withheld): Effect.Effect<never, StreamError | W> => {
                            if (reason === "not-streamed") {
                                return Effect.fail(unstreamable(version ?? ""));
                            }
                            return refusedBy === undefined
                                ? Effect.die("a stream was withheld though its check let it go")
                                : Effect.fail(refusedBy);
                        },
                    );
                    // The deadline covers the call from the moment it is made to its ending on
                    // the server, the wait for a connection included, as a plain call's does. At
                    // the deadline the call is withdrawn, which cancels a stream still running,
                    // and the reader is told whether it had been written (ruling 12 on N18).
                    const bounded =
                        deadline === undefined
                            ? ending
                            : Effect.timeoutOrElse(ending, {
                                  duration: deadline,
                                  orElse: () =>
                                      Effect.suspend(() => {
                                          const was = withdraw(admitted);
                                          return Effect.fail(
                                              was.was === "written" ||
                                                  (was.was === "settled" &&
                                                      admitted.ending?.kind === "outcome" &&
                                                      admitted.ending.outcome.sent)
                                                  ? new SurrealTimeoutError({ sent: true })
                                                  : new SurrealTimeoutError({ sent: false }),
                                          );
                                      }),
                              });
                    yield* Effect.forkScoped(
                        Effect.matchEffect(bounded, {
                            onFailure: (error) =>
                                Effect.sync(() => {
                                    Queue.failCauseUnsafe(queue, Cause.fail(error));
                                }),
                            onSuccess: () =>
                                Effect.sync(() => {
                                    Queue.endUnsafe(queue);
                                }),
                        }),
                    );
                    return Stream.fromQueue(queue);
                }),
            );

        const unstreamable = (known: string) =>
            new SurrealUnsupportedFeatureError({ feature: "query-streaming", version: known });

        /** A reader is told its stream failed, and let go of. */
        const failStream = (id: CallId<Owner>, error: StreamError): void => {
            const reader = streamReaders.get(id);
            if (reader === undefined) return;
            streamReaders.delete(id);
            reader.fail(error);
        };

        // ---- The sink: what the section's commands do.

        const apply = (command: ConnectionCommand<Owner>): undefined => {
            switch (command.kind) {
                case "settle":
                    return calls.settle(command);
                case "close-socket":
                    return socketOf(command.generation)?.socket.end(
                        endOf(command.reason, sendFailure),
                    );
                case "wake-at":
                    Queue.offerUnsafe(wakes, command.at);
                    return undefined;
                case "chunk": {
                    const reader = streamReaders.get(command.id);
                    if (reader === undefined) return undefined;
                    if (reader.offer(chunkOf(command.chunk))) return undefined;
                    // The reader fell too far behind: its stream is let go of, and cancelled.
                    failStream(
                        command.id,
                        new SurrealProtocolError({
                            reason: "broken-stream",
                            cause: `the reader fell ${streamBuffer} chunks behind`,
                        }),
                    );
                    section.cancel(command.id);
                    return undefined;
                }
                case "fallback":
                    // The server refused to stream before it began: it cannot. The call's own
                    // settle, with the refusal, follows.
                    failStream(command.id, unstreamable(version ?? ""));
                    return undefined;
                case "live-ready":
                    drainLive(command.generation, command.id);
                    return undefined;
                case "frame-fault":
                    // A frame that cannot be read may be a lost answer. The socket is ended, so
                    // its calls fail as sent instead of waiting for ever.
                    return socketOf(command.generation)?.socket.end({ kind: "errored" });
            }
        };

        const sink: Sink<Owner, Withheld> = {
            send: (write: Write<Owner>): Sent<Withheld> => {
                const open = socketOf(write.generation);
                if (open === undefined) return { kind: "no-socket" };
                // A stream's reader reads chunks: a query this socket would send whole is not one.
                if (streamReaders.has(write.id) && !write.streamed) {
                    return { kind: "withheld", reason: "not-streamed" };
                }
                if (!calls.mayWrite(write.id)) return { kind: "withheld", reason: "rechecked" };
                try {
                    open.socket.send(write.bytes);
                } catch (cause) {
                    sendFailure = cause;
                    return { kind: "threw" };
                }
                return { kind: "returned" };
            },
            refused: calls.refuse,
            command: apply,
            ignored: (input, why) => {
                if (input.kind === "live-subscribe") refusedSubscription(input.id, why);
                return undefined;
            },
        };
        const section = makeSection(made, sink, now);

        /**
         * Reports a socket's end, in the turn it ends: the connection learns the socket is gone,
         * and ends what it had of it, its live queries and streams after what they hold.
         */
        const ended = (open: Current<Owner>): undefined => {
            if (current !== open) return undefined;
            current = undefined;
            // Closing hands the connection `shutdown` instead, which says why.
            if (closing) return undefined;
            section.input({ kind: "socket-closed", generation: open.generation });
            return undefined;
        };

        // ---- The connection's clock: one wake at a time.

        /**
         * Steps the connection from a fiber, and returns once the step has been applied. A fiber
         * that a step resumed runs inside that step, so what it gives the section is queued: it
         * yields once, which lets the outer step finish and apply it.
         */
        const step = (input: ConnectionInput<Owner>): Effect.Effect<void> =>
            Effect.suspend(() =>
                section.input(input) === "applied" ? Effect.void : Effect.yieldNow,
            );

        /** Wakes the connection at the time it last asked for, with `tick`. */
        const timer = Effect.gen(function* () {
            let at: Instant | undefined;
            for (;;) {
                if (at === undefined) {
                    at = yield* Queue.take(wakes);
                    continue;
                }
                const wait = Math.max(0, at - clock.currentTimeMillisUnsafe());
                const sooner: Instant | undefined = yield* Effect.timeoutOrElse(Queue.take(wakes), {
                    duration: Duration.millis(wait),
                    orElse: () => Effect.succeed(undefined),
                });
                if (sooner !== undefined) {
                    at = sooner;
                    continue;
                }
                at = undefined;
                yield* step({ kind: "tick", at: now() });
            }
        });

        // ---- One connection attempt, in a scope of its own.

        let attempts = 0;

        /** A handshake that did not give the connection the evidence it needs: the attempt fails. */
        const noEvidence = (handshake: HandshakeStep) =>
            Effect.fail(
                new SurrealConnectError({
                    attempts,
                    cause: `no evidence of the ${handshake} step`,
                }),
            );

        /**
         * The handshake of one socket: the version check, then the restore of every session the
         * transport knows (decision 24). It gives the input that ends it, with the connection's
         * evidence of each step that passed, and how each session was authenticated.
         */
        const handshake = (open: Current<Owner>) =>
            Effect.gen(function* () {
                const call = (at: HandshakeStep, request: RpcRequest) =>
                    handshakeCall(
                        section,
                        calls,
                        open.generation,
                        at,
                        request,
                        options.handshakeTimeout,
                    );
                const answer = yield* call("version", { method: "version" });
                const passedVersion = answer.passed;
                if (passedVersion === undefined || passedVersion.step !== "version") {
                    return yield* noEvidence("version");
                }
                const reported = answer.value;
                if (typeof reported !== "string") {
                    return yield* Effect.fail(
                        new SurrealConnectError({ attempts, cause: { version: reported } }),
                    );
                }
                if (checkVersion && !isVersionSupported(reported)) {
                    return yield* Effect.fail(
                        new SurrealUnsupportedVersionError({
                            version: reported,
                            minimum: MINIMUM_VERSION,
                            maximum: MAXIMUM_VERSION,
                        }),
                    );
                }
                version = reported;

                /** A restore `let` the server refused before the session was authenticated. */
                interface Retried {
                    readonly request: RestoreCall;
                    readonly refused: ServerFailure;
                }
                let authentication: Passed<Owner, "authenticate"> | "unauthenticated" =
                    "unauthenticated";
                const evidence: Array<Passed<Owner, "restore">> = [];
                const reports: Array<Restored> = [];

                /**
                 * A restore call. One the server answered with an error was carried out and
                 * refused, so its outcome is known: the ledger stops restoring it, the report
                 * names it, and the handshake goes on (N02). Any other failure fails the attempt.
                 * It answers whether the session still exists.
                 */
                /** The ledger stops restoring a refused call, and the report names it. */
                const drop = (
                    session: SessionKey,
                    request: RestoreCall,
                    refused: ServerFailure,
                ) => {
                    ledger.refusedRestore(request);
                    const name = request.method === "let" ? request.params?.[0] : undefined;
                    oweTo(session).dropped.push({
                        method: request.method,
                        ...(typeof name === "string" ? { variable: name } : {}),
                        error: refused,
                    });
                };

                const restoreCall = (
                    session: SessionKey,
                    request: RestoreCall,
                    deferred?: Array<Retried>,
                ) =>
                    Effect.matchEffect(call("restore", request), {
                        onFailure: (error) => {
                            const refused = refusalOf(error);
                            if (refused === undefined) return Effect.fail(error);
                            // A `let` refused before the session is authenticated may be one
                            // the server allows only after: a 2.x server refuses every `let`
                            // before a sign-in. It is sent once more after the session is
                            // authenticated (ruling 16), and dropped only if refused again.
                            if (request.method === "let" && deferred !== undefined) {
                                deferred.push({ request, refused });
                                return Effect.succeed(true);
                            }
                            drop(session, request, refused);
                            return Effect.succeed(request.method !== "attach");
                        },
                        onSuccess: (got) => {
                            if (got.passed?.step !== "restore") return noEvidence("restore");
                            evidence.push(got.passed);
                            return Effect.succeed(true);
                        },
                    });

                /**
                 * One way to authenticate. A refusal by the server says this way did not work, and
                 * the next is tried; anything else fails the attempt. A call that may have reached
                 * the server is never sent again: a refresh token is spent before it is sent.
                 */
                const tryAuth = (request: RpcRequest, refusals: Array<RestoreRefusal>) =>
                    Effect.matchEffect(call("authenticate", request), {
                        onFailure: (error) => {
                            const refused = refusalOf(error);
                            if (refused === undefined) return Effect.fail(error);
                            refusals.push(refused);
                            return Effect.succeed(undefined);
                        },
                        onSuccess: (got) =>
                            Effect.sync(() => {
                                if (
                                    got.passed?.step === "authenticate" &&
                                    authentication === "unauthenticated"
                                ) {
                                    authentication = got.passed;
                                }
                                return got.passed?.step === "authenticate" ? got : undefined;
                            }),
                    });

                /** What a report of `session` carries of what is owed to it. */
                const debtOf = (session: SessionKey) => {
                    const debt = owed.get(session);
                    const dropped = debt?.dropped ?? [];
                    const tokens = debt?.tokens;
                    return {
                        ...(dropped.length === 0 ? {} : { dropped: [...dropped] }),
                        ...(tokens === undefined
                            ? {}
                            : { access: tokens.access, refresh: tokens.refresh }),
                    };
                };
                const told = new Set<SessionKey>();

                const at = yield* Clock.currentTimeMillis;
                for (const session of ledger.sessions()) {
                    const plan = ledger.plan(session, at, renewal);
                    if (plan === undefined) continue;
                    let exists = true;
                    const deferred: Array<Retried> = [];
                    for (const request of plan.calls) {
                        if (!exists) break;
                        exists = yield* restoreCall(session, request, deferred);
                    }
                    if (!exists) {
                        told.add(session);
                        reports.push({
                            session,
                            authentication: "unauthenticated",
                            refusals: [],
                            ...debtOf(session),
                        });
                        continue;
                    }
                    const onSession = session === undefined ? {} : { session };
                    let how: RestoredAuthentication = "unauthenticated";
                    const refusals: Array<RestoreRefusal> = [];
                    const token = plan.auth.token;
                    if (token !== undefined) {
                        const got = yield* tryAuth(
                            {
                                method: "authenticate",
                                params: authenticateParams(token),
                                ...onSession,
                            },
                            refusals,
                        );
                        if (got !== undefined) how = "token";
                    }
                    const provider = plan.auth.credentials;
                    if (how === "unauthenticated" && provider !== undefined) {
                        // A provider that fails is a refusal of this way: the next is tried, and
                        // the report keeps its failure.
                        const credentials = yield* Effect.match(provider, {
                            onFailure: (failure) => ({ given: false, failure }) as const,
                            onSuccess: (value) => ({ given: true, value }) as const,
                        });
                        // What the provider gave: credentials to sign in with, a token to
                        // authenticate with as it is, or no authentication (`ProvidedAuth`).
                        const provided = credentials.given
                            ? providedCall(credentials.value)
                            : undefined;
                        if (!credentials.given) refusals.push(credentials.failure);
                        else if (provided !== undefined) {
                            const got = yield* tryAuth(
                                {
                                    method: provided.method,
                                    params: provided.params,
                                    ...onSession,
                                },
                                refusals,
                            );
                            const tokens =
                                got === undefined
                                    ? undefined
                                    : provided.method === "authenticate"
                                      ? { access: provided.token, refresh: undefined }
                                      : tokensOf(got.value);
                            if (tokens !== undefined) {
                                ledger.authenticated(session, tokens);
                                oweTo(session).tokens = tokens;
                                how = "credentials";
                            }
                        }
                    }
                    if (how === "unauthenticated" && plan.auth.refresh) {
                        const spent = ledger.spend(session);
                        if (spent !== undefined) {
                            const got = yield* tryAuth(
                                {
                                    method: "refresh",
                                    params: [refreshParams(spent)],
                                    ...onSession,
                                },
                                refusals,
                            );
                            const tokens = got === undefined ? undefined : tokensOf(got.value);
                            if (tokens !== undefined) {
                                ledger.authenticated(session, tokens);
                                oweTo(session).tokens = tokens;
                                how = "refresh";
                            }
                        }
                    }
                    // A refused `let` is sent once more after the session was authenticated;
                    // with no authentication it would be refused again, and is dropped now.
                    for (const { request, refused } of deferred) {
                        if (how === "unauthenticated") drop(session, request, refused);
                        else yield* restoreCall(session, request);
                    }
                    if (how === "unauthenticated") {
                        ledger.unauthenticated(session);
                        // Tokens owed from an earlier attempt are no longer the session's.
                        const debt = owed.get(session);
                        if (debt !== undefined) debt.tokens = undefined;
                    }
                    told.add(session);
                    reports.push({ session, authentication: how, refusals, ...debtOf(session) });
                }
                // A session the ledger let go of in an attempt that was lost, for a refused
                // `attach`, is restored no more; what is owed to it is reported all the same.
                for (const session of owed.keys()) {
                    if (told.has(session)) continue;
                    const debt = debtOf(session);
                    if (debt.dropped === undefined) continue;
                    reports.push({
                        session,
                        authentication: "unauthenticated",
                        refusals: [],
                        ...debt,
                    });
                }

                const done: ConnectionInput<Owner> = {
                    kind: "handshake-done",
                    generation: open.generation,
                    version: passedVersion,
                    authentication,
                    restored: evidence,
                };
                return { done, reports };
            });

        /**
         * One attempt: it fails if no socket became ready, and succeeds when a socket that was
         * ready has ended. Everything it made is released when it returns.
         */
        const attempt = Effect.scoped(
            Effect.gen(function* () {
                attempts += 1;
                const socket = yield* Effect.mapError(
                    dial(make, url, formats, ladder),
                    (error) => new SurrealConnectError({ attempts, cause: error.cause }),
                );
                inUse = dialectOf(codecs, socket.protocol).codec;
                yield* step({ kind: "socket-opened", protocol: socket.protocol, at: now() });
                const state = section.state();
                if (state.phase !== "handshaking") {
                    return yield* Effect.fail(
                        new SurrealConnectError({
                            attempts,
                            cause: `the connection is ${state.phase}`,
                        }),
                    );
                }
                const open: Current<Owner> = { generation: state.generation, socket };
                current = open;
                socket.onEnd(() => ended(open));
                // A server's protocol ping shows the socket alive, as its pong would.
                socket.onPing(() => {
                    section.input({ kind: "alive", generation: open.generation, at: now() });
                    return undefined;
                });
                // Whatever ends the attempt, the connection learns the socket is gone.
                yield* Effect.addFinalizer(() => Effect.sync(() => ended(open)));
                socket.receive((frame) => {
                    if (frame.kind !== "bytes") return socket.end({ kind: "errored" });
                    section.input({
                        kind: "frame",
                        generation: open.generation,
                        data: frame.bytes,
                        at: now(),
                    });
                    return undefined;
                });

                // The handshake, unless the socket ends first.
                const shaken = yield* Effect.raceFirst(
                    Effect.mapError(
                        handshake(open),
                        (error): AttemptFailure =>
                            error._tag === "SurrealConnectError"
                                ? new SurrealConnectError({ attempts, cause: error.cause })
                                : error,
                    ),
                    Effect.flatMap(socket.ended, (why) =>
                        Effect.fail(new SurrealConnectError({ attempts, cause: why })),
                    ),
                );
                yield* step(shaken.done);
                const after = section.state();
                if (after.phase !== "ready" || after.generation !== open.generation) {
                    return yield* Effect.fail(
                        new SurrealConnectError({
                            attempts,
                            cause: "the handshake did not finish",
                        }),
                    );
                }
                attempts = 0;
                yield* SubscriptionRef.set(status, "connected");
                // Published, what was owed is told: it is let go of in the same turn. The reports
                // go out before the first readiness is told: a waiter of `ready` may run inside
                // `doneUnsafe` and subscribe there, and the first handshake's report, of a socket
                // nothing was restored on, is no restore of the client's (decision 24).
                owed.clear();
                for (const report of shaken.reports) PubSub.publishUnsafe(restored, report);
                Deferred.doneUnsafe(started, Exit.void);
                yield* socket.ended;
            }),
        );

        /** Narrows a failure of an attempt to what starting can fail with. */
        const asReadyFailure = (error: AttemptFailure): ReadyFailure => {
            switch (error._tag) {
                case "SurrealConnectError":
                case "SurrealUnsupportedVersionError":
                    return error;
            }
            // A call of the handshake that failed: the attempt failed to connect.
            return new SurrealConnectError({ attempts, cause: error });
        };

        /** Stops for good: the schedule gave up, or the failure is not one a retry can mend. */
        const giveUp = (failure: ReadyFailure) =>
            Effect.gen(function* () {
                section.input({ kind: "shutdown", reason: "reconnect-exhausted" });
                yield* SubscriptionRef.set(status, "closed");
                Deferred.doneUnsafe(started, Exit.fail(failure));
            });

        /**
         * Attempts until one is ready and has ended, then again. Each outage has a fresh step of the
         * schedule, so the budget starts again once a socket was ready. As in 2.2.2
         * (`websocket.ts:246-249`), the schedule's wait comes before every attempt but the first
         * of the connection, a socket that dropped after it was ready included.
         */
        const supervise = Effect.gen(function* () {
            if (!configured) {
                return yield* giveUp(
                    new SurrealConnectError({
                        attempts: 0,
                        cause: "the heartbeat's options are not lengths of time it can keep",
                    }),
                );
            }
            let first = true;
            for (;;) {
                const next = yield* Schedule.toStepWithSleep(schedule);
                let last: ReadyFailure | undefined;
                for (;;) {
                    if (!first) {
                        const waited = yield* Effect.exit(next(last));
                        if (Exit.isFailure(waited)) {
                            const found = Exit.findErrorOption(waited);
                            if (found._tag === "None") {
                                return yield* Effect.orDie(Effect.failCause(waited.cause));
                            }
                            // The schedule is done: it gives up with the last failure.
                            return yield* giveUp(
                                last ??
                                    new SurrealConnectError({
                                        attempts,
                                        cause: "no attempt allowed",
                                    }),
                            );
                        }
                    }
                    first = false;
                    const exit = yield* Effect.exit(Effect.mapError(attempt, asReadyFailure));
                    if (Exit.isSuccess(exit)) break;
                    const failure = Exit.findErrorOption(exit);
                    // An interruption or a defect: not a failure of the connection.
                    if (failure._tag === "None")
                        return yield* Effect.orDie(Effect.failCause(exit.cause));
                    // Each failure is told to a watcher as it happens (ruling 4).
                    PubSub.publishUnsafe(failed, failure.value);
                    if (isFatal(failure.value)) return yield* giveUp(failure.value);
                    last = failure.value;
                }
                yield* SubscriptionRef.set(status, "reconnecting");
            }
        });

        // Finalizers run last first. So on closing: `closing` is set, the supervisor and with it
        // the socket are stopped, the timer is stopped, and then the connection is shut down. A
        // connection closed before it was ever ready tells whoever waits for it that it is
        // unavailable.
        yield* Effect.addFinalizer(() =>
            Effect.andThen(
                Effect.sync(() => {
                    Deferred.doneUnsafe(shut, Exit.void);
                    section.input({ kind: "shutdown", reason: "closed" });
                    Deferred.doneUnsafe(
                        started,
                        Exit.fail(new SurrealConnectError({ attempts, cause: "closed" })),
                    );
                }),
                SubscriptionRef.set(status, "closed"),
            ),
        );
        yield* Effect.addFinalizer(() => PubSub.shutdown(restored));
        const clockFiber = yield* FiberHandle.make<void, never>();
        yield* FiberHandle.run(clockFiber, timer);
        const supervisor = yield* FiberHandle.make<void, never>();
        yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
                closing = true;
            }),
        );
        yield* FiberHandle.run(supervisor, supervise);

        /**
         * The health check: `GET /health` beside the socket's address, as 2.2.2's
         * `requestHealthEndpoint` asks it over WebSocket. It is not a call of the connection, so
         * it does not wait for a socket. After the connection closed it fails at once, and one in
         * flight when it closes is ended, as a written call is.
         */
        const fetch: Fetch =
            options.health?.fetch ?? ((input, init) => globalThis.fetch(input, init));
        const healthEndpoint = endpointOf(httpUrlOf(url), { kind: "health" });
        const health = Effect.suspend(
            (): Effect.Effect<void, HealthFailure> =>
                Deferred.isDoneUnsafe(shut)
                    ? Effect.fail(new SurrealConnectionUnavailableError({ reason: "closed" }))
                    : Effect.raceFirst(
                          // The limit of `withRequestTimeout` around the caller, else the configured one.
                          Effect.flatMap(limitOf(options.requestTimeout), (limit) =>
                              askHealth(fetch, healthEndpoint, {}, limit),
                          ),
                          Effect.andThen(
                              Deferred.await(shut),
                              Effect.fail(
                                  new SurrealCallTerminatedError({
                                      method: "ping",
                                      reason: "closed",
                                  }),
                              ),
                          ),
                      ),
        );

        /**
         * The server's endpoints beside `/rpc`, asked over HTTP beside the socket's address with
         * the session's namespace, database and token, as 2.2.2's `fetchSurreal` asks `/import`
         * from a WebSocket connection. Like the health check, it does not wait for a socket.
         */
        const site: EndpointSite = {
            fetch: options.endpoints?.fetch ?? fetch,
            url: httpUrlOf(url),
            requestTimeout: options.requestTimeout,
            session: (asked) => {
                const view = ledger.view(asked.session);
                return {
                    ...(view?.namespace === undefined ? {} : { namespace: view.namespace }),
                    ...(view?.database === undefined ? {} : { database: view.database }),
                    ...(view?.access === undefined ? {} : { token: view.access }),
                };
            },
            closed: () => Deferred.isDoneUnsafe(shut),
            closing: Deferred.await(shut),
            ownFetch: options.endpoints?.fetch === undefined && options.health?.fetch === undefined,
        };
        /**
         * The caller's calls that change who a session is, out now, by session: from when each is
         * made until it ends. The endpoint renewal's own sign-in is not written while one is.
         */
        const authenticating = new Map<RpcRequest["session"], number>();
        const authenticatingWhile = <A, E>(
            call: RpcRequest,
            effect: Effect.Effect<A, E>,
        ): Effect.Effect<A, E> =>
            callerAuthenticates(call.method)
                ? Effect.acquireUseRelease(
                      Effect.sync(() => {
                          authenticating.set(
                              call.session,
                              (authenticating.get(call.session) ?? 0) + 1,
                          );
                      }),
                      () => effect,
                      () =>
                          Effect.sync(() => {
                              const left = (authenticating.get(call.session) ?? 1) - 1;
                              if (left === 0) authenticating.delete(call.session);
                              else authenticating.set(call.session, left);
                          }),
                  )
                : effect;
        // A token the server refuses at an endpoint is renewed through the session's provider,
        // as 2.2.2 renews it from a WebSocket connection (`internal/endpoint-renewal.ts`).
        const endpointRenewal: RenewalSite = {
            ask: (made) => askEndpoint(site, made),
            ledger,
            authenticate: (call, mayWrite) =>
                userCall<Owner, "superseded">(section, calls, call, {
                    timeout: options.requestTimeout,
                    // Never written while the caller's own authenticating call on the session is
                    // out: which of the two the server applied last would be unknown.
                    recheck: () =>
                        (authenticating.get(call.session) ?? 0) === 0 && mayWrite()
                            ? undefined
                            : "superseded",
                }),
            renewed: (report) => {
                PubSub.publishUnsafe(restored, report);
            },
            requestTimeout: options.requestTimeout,
        };
        const endpoint = renewingEndpoint(endpointRenewal);
        const endpointStream = renewingStream({
            stream: (made) => streamEndpoint(site, made),
            renew: (session, refused) =>
                Effect.map(
                    renewOnce(endpointRenewal, session, refused),
                    (renewed) => renewed !== undefined,
                ),
            view: (session) => ledger.view(session),
            requestTimeout: options.requestTimeout,
        });

        /** One user call, told to the ledger as it ends. */
        const request = <W = never>(
            call: RpcRequest,
            callOptions?: RequestOptions<W>,
        ): Effect.Effect<unknown, CallError | W> =>
            authenticatingWhile(
                call,
                traced(
                    "websocket",
                    call.method,
                    userCall<Owner, W>(section, calls, call, {
                        timeout: callOptions?.timeout ?? options.requestTimeout,
                        observe: (delivered: Delivered) => ledger.observe(call, delivered),
                        recheck: callOptions?.recheck,
                        options:
                            callOptions?.compensate === undefined
                                ? undefined
                                : { compensate: callOptions.compensate },
                    }),
                ),
            );

        return {
            request,
            copy,
            status: {
                current: SubscriptionRef.get(status),
                changes: SubscriptionRef.changes(status),
            },
            supports: (feature) => version !== undefined && supports(version, feature),
            session: watched.session,
            version: () => version,
            ready: Deferred.await(started),
            notifications,
            stream: (call, streamOptions) =>
                Stream.withSpan(stream(call, streamOptions), rpcSpanName(call.method), {
                    kind: "client",
                    attributes: rpcSpanAttributes("websocket", call.method),
                }),
            credentials: (session, provider) =>
                Effect.sync(() => ledger.provide(session, provider)),
            restores: Stream.fromPubSub(restored),
            failures: Stream.fromPubSub(failed),
            health,
            endpoint,
            endpointStream,
        } satisfies WebSocketConnection;
    });

// ---------------------------------------------------------------------------------------------
// The layer
// ---------------------------------------------------------------------------------------------

/** The request of a call, as the machine frames it. */
const requestOf = (call: Call): RpcRequest => ({
    method: call.method,
    params: call.params,
    ...(call.session === undefined ? {} : { session: call.session }),
    ...(call.transaction === undefined ? {} : { txn: call.transaction }),
});

/** A UUID read from an answer: one already decoded, or text that parses as one. */
const uuidOf = (value: unknown): Sqon.Uuid | undefined => {
    if (value instanceof Sqon.Uuid) return value;
    if (typeof value !== "string") return undefined;
    try {
        return new Sqon.Uuid(value);
    } catch {
        return undefined;
    }
};

/**
 * The id of a transaction, from the server's answer to `begin`: a UUID, decoded or as text that
 * parses as one. Anything else is an answer the call cannot have, so the id that `commit` and
 * `cancel` turn back into a UUID always is one (F35).
 */
const transactionOf = (value: unknown): Effect.Effect<TransactionId, SurrealProtocolError> => {
    const uuid = uuidOf(value);
    if (uuid === undefined) {
        return Effect.fail(new SurrealProtocolError({ reason: "unexpected-answer", cause: value }));
    }
    // type assertion: a transaction's id is read from the server's answer, which is where this sealed id is made (v3/TYPES.md technique 2); it was parsed as a UUID just above
    const transaction = uuid.toString() as TransactionId;
    return Effect.succeed(transaction);
};

/**
 * What undoes a call the server answered after its caller had stopped waiting: a transaction
 * begun late is cancelled, on the session it was begun on, and a session attached late is
 * detached. It is a new call, sent once; the call itself is never sent again.
 */
const compensationOf = (request: RpcRequest): Compensate | undefined => {
    const onSession = request.session === undefined ? {} : { session: request.session };
    if (request.method === "attach") return () => ({ method: "detach", ...onSession });
    if (request.method !== "begin") return undefined;
    return (answer) => {
        const uuid = uuidOf(answer);
        return uuid === undefined ? undefined : { method: "cancel", params: [uuid], ...onSession };
    };
};

/**
 * The transport service and the four capabilities of one connection. Each capability holds the
 * connection's identity, made here once, so an operation can tell by reference that a capability
 * in its context is its own client's (decision 30).
 */
const contextOf = (opened: WebSocketConnection) => {
    const id = connection();
    const call = (request: RpcRequest) => opened.request(request);
    const onSession = (session: SessionId | undefined) =>
        session === undefined ? {} : { session };

    function request(made: CheckedCall): Effect.Effect<unknown, RequestFailure | SurrealUsageError>;
    function request(made: Call): Effect.Effect<unknown, RequestFailure>;
    function request(
        made: Call | CheckedCall,
    ): Effect.Effect<unknown, RequestFailure | SurrealUsageError> {
        const sent = requestOf(made);
        const undo = made.compensate;
        const compensate: Compensate | undefined =
            undo === undefined
                ? compensationOf(sent)
                : (answer) => {
                      const next = undo(answer);
                      return next === undefined ? undefined : requestOf(next);
                  };
        const extra = {
            ...(made.timeout === undefined ? {} : { timeout: made.timeout }),
            ...(compensate === undefined ? {} : { compensate }),
        };
        const batch: BatchCall = made;
        const check = batch[batchCheck];
        if (check !== undefined) {
            const session = "recheck" in made ? made.recheck : undefined;
            return opened.request(sent, { ...extra, recheck: () => session?.() ?? check() });
        }
        return "recheck" in made
            ? opened.request(sent, { recheck: made.recheck, ...extra })
            : opened.request(sent, extra);
    }

    const transport: BatchTransport = {
        [batchVersion]: opened.version,
        connection: id,
        request,
        supports: opened.supports,
        copy: opened.copy,
        session: opened.session,
        status: opened.status,
        ready: opened.ready,
        health: opened.health,
        credentials: opened.credentials,
        restores: opened.restores,
        failures: opened.failures,
    };
    const live: LiveShape = {
        capability: "live",
        connection: id,
        notifications: opened.notifications,
    };
    const attach = (timeout: Duration.Input | undefined) =>
        Effect.suspend(() => {
            // type assertion: the transport makes a session's id here, once, from a new UUID
            // (v3/TYPES.md technique 2). It is sealed, so no caller can make one up.
            const session = Sqon.Uuid.v4().toString() as SessionId;
            const sent: RpcRequest = { method: "attach", session };
            const compensate = compensationOf(sent);
            return Effect.as(
                opened.request(sent, {
                    ...(compensate && { compensate }),
                    ...(timeout === undefined ? {} : { timeout }),
                }),
                session,
            );
        });
    const sessions: SessionsShape = {
        capability: "sessions",
        connection: id,
        attach: Effect.flatMap(Effect.service(CurrentRequestTimeout), attach),
        attachWithTimeout: attach,
        detach: (session) => Effect.asVoid(call({ method: "detach", session })),
    };
    const unsupported = (feature: ServerFeature) =>
        new SurrealUnsupportedFeatureError({ feature, version: opened.version() ?? "" });
    // `begin` carries its check to the turn it is written, as a plain call does (decision 33).
    function begin(
        session: SessionId | undefined,
        options: CheckedBeginOptions,
    ): Effect.Effect<
        TransactionId,
        RequestFailure | SurrealUnsupportedFeatureError | SurrealUsageError
    >;
    function begin(
        session: SessionId | undefined,
        options?: BeginOptions,
    ): Effect.Effect<TransactionId, RequestFailure | SurrealUnsupportedFeatureError>;
    function begin(
        session: SessionId | undefined,
        options: BeginOptions | CheckedBeginOptions = {},
    ): Effect.Effect<
        TransactionId,
        RequestFailure | SurrealUnsupportedFeatureError | SurrealUsageError
    > {
        return Effect.suspend(
            (): Effect.Effect<
                TransactionId,
                RequestFailure | SurrealUnsupportedFeatureError | SurrealUsageError
            > => {
                if (opened.version() !== undefined && !opened.supports("transactions")) {
                    return Effect.fail(unsupported("transactions"));
                }
                const made: RpcRequest = { method: "begin", ...onSession(session) };
                const compensate = compensationOf(made);
                const timeout = {
                    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
                    ...(compensate === undefined ? {} : { compensate }),
                };
                const answer =
                    "recheck" in options
                        ? opened.request(made, { recheck: options.recheck, ...timeout })
                        : opened.request(made, timeout);
                return Effect.flatMap(answer, transactionOf);
            },
        );
    }
    function stream(
        made: CheckedCall,
    ): Stream.Stream<
        StreamChunk,
        RequestFailure | SurrealUnsupportedFeatureError | SurrealUsageError
    >;
    function stream(
        made: Call,
    ): Stream.Stream<StreamChunk, RequestFailure | SurrealUnsupportedFeatureError>;
    function stream(
        made: Call | CheckedCall,
    ): Stream.Stream<
        StreamChunk,
        RequestFailure | SurrealUnsupportedFeatureError | SurrealUsageError
    > {
        const timeout = made.timeout === undefined ? {} : { timeout: made.timeout };
        return "recheck" in made
            ? opened.stream(requestOf(made), { recheck: made.recheck, ...timeout })
            : opened.stream(requestOf(made), timeout);
    }
    const transactions: TransactionsShape = {
        capability: "transactions",
        connection: id,
        begin,
        commit: (transaction, session) =>
            Effect.asVoid(
                call({
                    method: "commit",
                    params: [new Sqon.Uuid(transaction)],
                    ...onSession(session),
                }),
            ),
        cancel: (transaction, session) =>
            Effect.asVoid(
                call({
                    method: "cancel",
                    params: [new Sqon.Uuid(transaction)],
                    ...onSession(session),
                }),
            ),
    };
    const streaming: StreamingShape = {
        capability: "streaming",
        connection: id,
        stream,
    };
    const endpoints: EndpointsShape = {
        capability: "endpoints",
        connection: id,
        request: opened.endpoint,
        stream: opened.endpointStream,
    };
    return Context.make(SurrealTransport, transport).pipe(
        Context.add(Capability.Live, live),
        Context.add(Capability.Sessions, sessions),
        Context.add(Capability.Transactions, transactions),
        Context.add(Capability.Streaming, streaming),
        Context.add(Capability.Endpoints, endpoints),
        Context.add(Capability.Transfer, {
            capability: "transfer",
            connection: id,
            via: { kind: "endpoints", endpoints },
        }),
    );
};

/**
 * The layer of one WebSocket connection: the transport and every capability, each holding the
 * connection's identity. The layer is built at once and calls wait for a connection that is
 * ready; the client's layer waits on `ready` when it starts `connected` (decision 23). It cannot
 * fail and needs nothing: what it can fail to do is the connection's, and is reported by `ready`.
 */
export const layer = (url: WebSocketUrl, options?: WebSocketOptions): WebSocketTransportLayer =>
    Layer.effectContext(Effect.map(open(url, options), contextOf));

/** The WebSocket transport (decision 15). */
export const WebSocketTransport: WebSocketTransportShape = Object.freeze({ layer });

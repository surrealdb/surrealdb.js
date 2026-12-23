/**
 * An embedded engine as a transport (decisions 15 and 30): the engine's own byte interface,
 * adapted to the contract of `Transport.ts` once, for `@surrealdb/node` and `@surrealdb/wasm`.
 *
 * An engine is the database itself, in the process or in a worker. There is no socket to lose, so
 * there is no machine, no reconnect and no handshake: a call is one `execute`, answered with its
 * value or the server's error. What the engine can do beyond a call is a capability, and an engine
 * names its four one by one (`Transport.EngineCapabilities`), so a capability added to the
 * WebSocket transport later is not claimed for it.
 *
 * Its streams stay pull-based. A streamed query reads one frame from the engine for each frame
 * the reader pulls, and nothing ahead of it: the engine holds one frame, so a reader that stops
 * pulling stops the scan, and one that stops reading closes the engine's stream when the
 * stream's scope closes. Notifications are pulled from the engine one at a time by one fiber,
 * which the layer's scope owns, and staged for each live query until its reader takes them.
 *
 * The engine is acquired in the layer's scope and released when it closes: the notification
 * fiber is interrupted first, then every call waiting on the engine ends as `closed` and every
 * live stream ends with `disconnected` after what it holds, then the engine is freed. A call made
 * after that fails at once, as never sent. The engine cannot be told to stop a statement it runs,
 * and closes its storage only once that statement ends, so when the close ended a call the engine
 * still runs, the release hands the engine its `free` and does not wait for that statement
 * (`release`).
 *
 * Shared by both engine packages; each gives `layer` what opens its engine, and releases it with
 * `release`. It takes the codec, the value classes and the reader of a server error from
 * `surrealdb`, which each engine's build keeps external, so there is one copy of each at run time
 * and a value the engine decodes is the class `surrealdb` exports (decision 4).
 */

import {
    Capability,
    CborCodec,
    isTransactionConflict,
    type LiveQueryId,
    type RpcMethod,
    readServerError,
    type ServerFailure,
    type SessionId,
    SurrealCallTerminatedError,
    type SurrealConnectError,
    SurrealConnectionUnavailableError,
    SurrealEncodeError,
    SurrealLiveClosedError,
    SurrealProtocolError,
    SurrealTimeoutError,
    SurrealTransport,
    SurrealUnsupportedFeatureError,
    type SurrealUsageError,
    type TransactionId,
    Transport,
    Uuid,
    versionSupports,
} from "@surrealdb/effect";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

// ---------------------------------------------------------------------------------------------
// What an engine package gives: its engine, as bytes in and bytes out
// ---------------------------------------------------------------------------------------------

/**
 * The engine rejected a call: it was closed, or failed inside. It never leaves this module: a
 * call that met one fails with `SurrealCallTerminatedError`, because the engine had the call and
 * whether it ran is not known.
 */
export class NativeRejection extends Data.TaggedError("NativeRejection")<{
    readonly cause: unknown;
}> {}

/** The text of what an engine threw: its message, or the text a worker sent in its place. */
const messageOf = (cause: unknown): string =>
    cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";

/** The frames of one streamed query, read one at a time. */
export interface NativeFrames {
    /** The next frame, or `null` after the last. Reading is what moves the query on. */
    readonly next: Effect.Effect<Uint8Array | null, NativeRejection>;
    /** Abandons the query. Safe to call after the last frame and more than once. */
    readonly close: Effect.Effect<void>;
}

/** An open engine. Every payload is one CBOR request; every answer is CBOR. */
export interface NativeEngine {
    /** The version of SurrealDB the engine embeds, as it reports it. */
    readonly version: string;
    readonly execute: (payload: Uint8Array) => Effect.Effect<Uint8Array, NativeRejection>;
    /**
     * Opens a streamed query. A failure before the query runs, such as an unknown transaction,
     * is a rejection here; everything after travels in the frames.
     */
    readonly queryStream: (payload: Uint8Array) => Effect.Effect<NativeFrames, NativeRejection>;
    /** The next live notification of the engine, or `null` once it sends no more. One reader. */
    readonly notification: Effect.Effect<Uint8Array | null, NativeRejection>;
    /** Runs SurrealQL text as an import, on the engine's own session. */
    readonly import: (text: string) => Effect.Effect<void, NativeRejection>;
    /** The database as SurrealQL text; `options` is the CBOR of the export's options. */
    readonly export: (options: Uint8Array) => Effect.Effect<string, NativeRejection>;
}

/**
 * Whether the layer's close left the engine running a call: it ended a call still waiting on the
 * engine, which runs the call to its end since it cannot be told to stop. Made once for each
 * layer, given to the effect that opens the engine and to `shapesOf`.
 */
export interface Running {
    /** True once the layer's close ended a call the engine was still running. */
    readonly left: () => boolean;
    /** Says that the layer's close ended a call the engine was still running. */
    readonly leave: () => void;
}

export const running = (): Running => {
    let left = false;
    return {
        left: () => left,
        leave: () => {
            left = true;
        },
    };
};

/**
 * Releases an engine in the scope that opened it (decision 21: nothing is left to run detached,
 * and no wait is without a bound). `free` hands the engine its release, which the engine takes at
 * once, so no call reaches it again; what it answers is the close of its storage. With nothing
 * left running, that is waited for, within `limit`, so a file-backed store is unlocked once the
 * layer is gone. When the close left a call running, the storage closes only once that call's
 * statement ends, and the close does not wait for it: `free` is handed over and not waited for.
 */
export const release = (
    left: Running,
    free: Effect.Effect<void, NativeRejection>,
    limit: Duration.Input,
): Effect.Effect<void> =>
    Effect.suspend(() =>
        left.left()
            ? // The race starts `free` first, in this turn, then ends with the other side.
              Effect.raceFirst(Effect.ignore(free), Effect.void)
            : Effect.ignore(
                  Effect.timeoutOrElse(free, {
                      duration: limit,
                      orElse: () =>
                          Effect.logWarning(
                              "surrealdb: the embedded engine did not close its storage in time",
                          ),
                  }),
              ),
    );

// ---------------------------------------------------------------------------------------------
// The wire
// ---------------------------------------------------------------------------------------------

/**
 * What a call to an engine can fail with. Exact: no HTTP and no socket. A call's own `timeout`
 * is applied here, so a call can time out; one handed to the engine says `sent: true`. A subset
 * of `Transport.RequestFailure`.
 */
export type EngineCallFailure =
    | SurrealConnectionUnavailableError
    | SurrealCallTerminatedError
    | SurrealTimeoutError<true>
    | SurrealTimeoutError<false>
    | SurrealEncodeError
    | SurrealProtocolError
    | ServerFailure;

/** What beginning a transaction can fail with: a call, or an engine older than 3.0. */
export type EngineBeginFailure = EngineCallFailure | SurrealUnsupportedFeatureError;

/**
 * The codec of the engines' wire, `cbor` as 2.2.2 sends it to them: the core's own, so what it
 * decodes is an instance of the classes `surrealdb` exports, prototype and all.
 */
const codec = new CborCodec({});

type Fields = Readonly<Record<string, unknown>>;

const isFields = (value: unknown): value is Fields =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** The request as the engine reads it: the call's id beside the call's own fields. */
const wire = (id: number, call: Transport.Call): Fields => ({
    id,
    method: call.method,
    ...(call.params.length === 0 ? {} : { params: call.params }),
    ...(call.session === undefined ? {} : { session: new Uuid(call.session) }),
    ...(call.transaction === undefined ? {} : { txn: new Uuid(call.transaction) }),
});

const encode = (request: Fields): Effect.Effect<Uint8Array, SurrealEncodeError> =>
    Effect.try({
        try: () => codec.encode(request),
        catch: (cause) => new SurrealEncodeError({ path: "", cause }),
    });

const decode = (bytes: Uint8Array): Effect.Effect<unknown, SurrealProtocolError> =>
    Effect.try({
        try: () => codec.decode<unknown>(bytes),
        catch: (cause) => new SurrealProtocolError({ reason: "unreadable-frame", cause }),
    });

/**
 * True when an engine's answer is its refusal. An engine answers with the value itself, not an
 * envelope, so a refusal is told from a value by its shape: an object whose one key is `error`,
 * holding the server's numeric `code` and its `message`. No answer of a method the client sends
 * has that shape: a query answers a list, and a record carries its `id`.
 */
export const isRefusal = (answer: unknown): answer is { readonly error: Fields } => {
    if (!isFields(answer)) return false;
    const keys = Object.keys(answer);
    if (keys.length !== 1 || keys[0] !== "error") return false;
    const error = answer.error;
    return isFields(error) && typeof error.code === "number" && typeof error.message === "string";
};

const answerOf = (
    bytes: Uint8Array,
): Effect.Effect<unknown, SurrealProtocolError | ServerFailure> =>
    Effect.flatMap(
        decode(bytes),
        (answer): Effect.Effect<unknown, ServerFailure> =>
            isRefusal(answer) ? Effect.fail(readServerError(answer.error)) : Effect.succeed(answer),
    );

// ---------------------------------------------------------------------------------------------
// Streamed queries
// ---------------------------------------------------------------------------------------------

/** What the reader of a stream holds of one statement until it finishes. */
interface Statement {
    batch: number;
    value?: unknown;
    /** What the statement's `value` frame reported of a trace, held with its value. */
    valueTrace?: unknown;
}

/**
 * A chunk of the contract, and on each but a failure what its frames reported of a trace, as the
 * server sent it, in order.
 */
type EngineChunk =
    | (Exclude<Transport.StreamChunk, { readonly kind: "failed" }> & {
          readonly traces: ReadonlyArray<unknown>;
      })
    | Extract<Transport.StreamChunk, { readonly kind: "failed" }>;

/**
 * Reads the frames of one `query_stream` into the contract's chunks, as 2.2.2 does
 * (`sdk/src/engine/stream.ts:56-160`): each `rows` frame is a batch of its statement; a `value`
 * is held until its statement's `finished`, which gives it as the statement's single value, or
 * ends the statement, or fails it with the server's error for that statement. A failure on the
 * terminal `end` belongs to no statement, and fails the stream. A frame of another shape is one
 * the client cannot read. Made once for each stream, since it counts the batches of each
 * statement.
 *
 * Each chunk keeps what its frames reported of a trace, as 2.2.2 does (`engine/rpc.ts:589`): a
 * `rows` chunk its frame's, and a statement's last chunk its held `value`'s and its `finished`'s,
 * in that order. They ride as `traces`, the field the WebSocket transport's chunks carry
 * (`connection/src/streams.ts`), which the client reads into the chunk's `trace`.
 */
const chunker = () => {
    const open = new Map<number, Statement>();
    const entryOf = (index: number) => {
        const found = open.get(index);
        if (found !== undefined) return found;
        const made: Statement = { batch: 0 };
        open.set(index, made);
        return made;
    };
    const unreadable = (frame: unknown) =>
        Stream.fail(new SurrealProtocolError({ reason: "unexpected-answer", cause: frame }));
    return (frame: unknown): Stream.Stream<EngineChunk, SurrealProtocolError | ServerFailure> => {
        if (!isFields(frame)) return unreadable(frame);
        const index = frame.index;
        switch (frame.stream) {
            case "begin":
                return Stream.empty;
            case "end":
                return isFields(frame.error)
                    ? Stream.fail(readServerError(frame.error))
                    : Stream.empty;
        }
        if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
            return unreadable(frame);
        }
        switch (frame.stream) {
            case "rows": {
                const entry = entryOf(index);
                const rows = Array.isArray(frame.values) ? frame.values : [];
                const traces = frame.trace === undefined ? [] : [frame.trace];
                return Stream.make({
                    kind: "rows",
                    statement: index,
                    batch: entry.batch++,
                    rows,
                    traces,
                });
            }
            case "value": {
                const entry = entryOf(index);
                entry.value = frame.value;
                if (frame.trace !== undefined) entry.valueTrace = frame.trace;
                return Stream.empty;
            }
            case "finished": {
                const entry = open.get(index);
                open.delete(index);
                const batch = entry?.batch ?? 0;
                if (isFields(frame.error)) {
                    const error = readServerError(
                        { ...frame.error, result: frame.error.message },
                        { statement: index },
                    );
                    return Stream.make({ kind: "failed", statement: index, batch, error });
                }
                const traces = [entry?.valueTrace, frame.trace].filter(
                    (trace) => trace !== undefined,
                );
                return frame.single === true
                    ? Stream.make({
                          kind: "single",
                          statement: index,
                          batch,
                          value: entry?.value,
                          traces,
                      })
                    : Stream.make({ kind: "finished", statement: index, batch, traces });
            }
        }
        return unreadable(frame);
    };
};

// ---------------------------------------------------------------------------------------------
// Live notifications
// ---------------------------------------------------------------------------------------------

/** How many notifications one live query holds before its reader takes them (decision 13). */
export const liveBuffer = 1024;
/** How many live queries may hold notifications that nobody reads. The oldest goes first. */
export const unreadQueries = 1024;

type LiveQueue = Queue.Queue<Transport.LiveNotification, SurrealLiveClosedError | Cause.Done>;

const actions = ["CREATE", "UPDATE", "DELETE"] as const;
type Action = (typeof actions)[number];
const isAction = (value: unknown): value is Action => actions.some((action) => action === value);

/** One notification of the engine, read: the query it is for, and what it says. */
type Routed =
    | { readonly id: string; readonly notification: Transport.LiveNotification }
    | { readonly id: string; readonly killed: true };

/** Reads a notification. One that names no query cannot be routed, and is `undefined`. */
export const routeOf = (payload: unknown): Routed | undefined => {
    if (!isFields(payload)) return undefined;
    const id = payload.id;
    if (!(id instanceof Uuid) && typeof id !== "string") return undefined;
    const key = id.toString();
    const action = payload.action;
    if (action === "KILLED") return { id: key, killed: true };
    if (!isAction(action)) return undefined;
    return { id: key, notification: { action, record: payload.record, value: payload.result } };
};

export interface Router {
    readonly route: (routed: Routed) => Effect.Effect<void>;
    readonly notifications: (
        id: LiveQueryId,
    ) => Stream.Stream<Transport.LiveNotification, SurrealLiveClosedError>;
    /** Ends every live stream, after what each holds. */
    readonly end: Effect.Effect<void>;
    /** How many ids the router holds, staged or forgotten. Within `2 * unreadQueries` and the readers. */
    readonly held: Effect.Effect<number>;
}

const closedWith = (reason: SurrealLiveClosedError["reason"], cause?: unknown) =>
    Cause.fail(new SurrealLiveClosedError({ reason, cause }));

/**
 * Routes notifications by the id of their live query. A notification that arrives before its
 * reader is staged, so none is lost between `LIVE SELECT` answering and the reader starting. A
 * full buffer fails its stream with `overflow` after the notifications it holds, and so does a
 * query whose unread notifications were let go because too many queries had some.
 *
 * What it holds is bounded, and each notification costs the same however many ids came before,
 * as staging does in `packages/connection/src/live.ts`: at most `unreadQueries` ids are staged
 * with nobody reading them, and when one more comes the one staged longest is forgotten. A
 * forgotten id holds no queue and is not counted as unread; at most `unreadQueries` of them are
 * remembered, the oldest let go first, so that a reader that comes for one is told `overflow`.
 * A notification for a forgotten id is let go of: its reader is told it lost some.
 */
export const makeRouter = (): Router => {
    /** Every id with a queue, read or not. */
    const queues = new Map<string, LiveQueue>();
    /** The ids of `queues` that nobody reads yet, in the order they were first heard of. */
    const unread = new Set<string>();
    /** Ids whose notifications were let go of, oldest first. Bounded by `unreadQueries`. */
    const forgotten = new Set<string>();
    let ended = false;

    const forget = (id: string) => {
        const queue = queues.get(id);
        if (queue !== undefined) Queue.shutdownUnsafe(queue);
        queues.delete(id);
        unread.delete(id);
        forgotten.add(id);
        if (forgotten.size > unreadQueries) {
            for (const oldest of forgotten) {
                forgotten.delete(oldest);
                break;
            }
        }
    };

    const makeQueue = Effect.gen(function* () {
        const queue = yield* Queue.bounded<
            Transport.LiveNotification,
            SurrealLiveClosedError | Cause.Done
        >(liveBuffer);
        if (ended) Queue.failCauseUnsafe(queue, closedWith("disconnected"));
        return queue;
    });

    const route = (routed: Routed): Effect.Effect<void> =>
        Effect.gen(function* () {
            if (forgotten.has(routed.id)) return;
            let queue = queues.get(routed.id);
            if (queue === undefined) {
                queue = yield* makeQueue;
                queues.set(routed.id, queue);
                unread.add(routed.id);
                if (unread.size > unreadQueries) {
                    for (const oldest of unread) {
                        // Let go of what nobody read, and say so to a reader that comes for it.
                        forget(oldest);
                        break;
                    }
                }
            }
            if ("killed" in routed) {
                Queue.failCauseUnsafe(queue, closedWith("killed"));
                return;
            }
            if (!Queue.offerUnsafe(queue, routed.notification)) {
                Queue.failCauseUnsafe(queue, closedWith("overflow"));
            }
        });

    const notifications = (
        id: LiveQueryId,
    ): Stream.Stream<Transport.LiveNotification, SurrealLiveClosedError> =>
        Stream.unwrap(
            Effect.gen(function* () {
                if (forgotten.delete(id)) {
                    return Stream.fail(
                        new SurrealLiveClosedError({ reason: "overflow", cause: undefined }),
                    );
                }
                const found = queues.get(id);
                const queue = found ?? (yield* makeQueue);
                if (found === undefined) queues.set(id, queue);
                unread.delete(id);
                return Stream.ensuring(
                    Stream.fromQueue(queue),
                    Effect.sync(() => {
                        if (queues.get(id) === queue) queues.delete(id);
                    }),
                );
            }),
        );

    const end = Effect.sync(() => {
        ended = true;
        for (const queue of queues.values()) {
            Queue.failCauseUnsafe(queue, closedWith("disconnected"));
        }
    });

    const held = Effect.sync(() => queues.size + forgotten.size);

    return { route, notifications, end, held };
};

// ---------------------------------------------------------------------------------------------
// The layer
// ---------------------------------------------------------------------------------------------

/** What an engine's layer provides: its transport and its four capabilities, named one by one. */
export interface EngineShapes {
    readonly transport: Transport.TransportShape & {
        readonly request: {
            (
                call: Transport.CheckedCall,
            ): Effect.Effect<unknown, EngineCallFailure | SurrealUsageError>;
            (call: Transport.Call): Effect.Effect<unknown, EngineCallFailure>;
        };
    };
    readonly live: Transport.LiveShape;
    readonly transfer: Transport.TransferShape;
    readonly sessions: Transport.SessionsShape & {
        readonly attach: Effect.Effect<SessionId, EngineCallFailure>;
        readonly detach: (session: SessionId) => Effect.Effect<void, EngineCallFailure>;
    };
    readonly transactions: Transport.TransactionsShape & {
        readonly begin: {
            (
                session: SessionId | undefined,
                options: Transport.CheckedBeginOptions,
            ): Effect.Effect<TransactionId, EngineBeginFailure | SurrealUsageError>;
            (
                session: SessionId | undefined,
                options?: Transport.BeginOptions,
            ): Effect.Effect<TransactionId, EngineBeginFailure>;
        };
        readonly commit: (
            transaction: TransactionId,
            session: SessionId | undefined,
        ) => Effect.Effect<void, EngineCallFailure>;
        readonly cancel: (
            transaction: TransactionId,
            session: SessionId | undefined,
        ) => Effect.Effect<void, EngineCallFailure>;
    };
    readonly streaming: Transport.StreamingShape & {
        readonly stream: {
            (
                call: Transport.CheckedCall,
            ): Stream.Stream<Transport.StreamChunk, EngineCallFailure | SurrealUsageError>;
            (call: Transport.Call): Stream.Stream<Transport.StreamChunk, EngineCallFailure>;
        };
    };
}

/** What a call that ran out of time fails with. */
type TimedOut = SurrealTimeoutError<true> | SurrealTimeoutError<false>;

/** The UUID an answer is, or names as text, as `begin`'s answer may; nothing for any other. */
const uuidOf = (answer: unknown): Uuid | undefined => {
    if (answer instanceof Uuid) return answer;
    if (typeof answer !== "string") return undefined;
    try {
        return new Uuid(answer);
    } catch {
        return undefined;
    }
};

/** How long the call that undoes a late answer waits, as the client's clean-ups wait. */
const undoLimit = Duration.seconds(5);

/**
 * How many times an undo is handed to the engine, at most, while the engine refuses it with a
 * transaction conflict, as the client bounds its clean-ups. A refused undo did nothing.
 */
const undoAttempts = 3;

/**
 * Whether an answer is a refusal by a transaction conflict: the error of a statement of a
 * query's answer, read by its kind, never its message.
 */
const refusedByConflict = (answer: unknown): boolean =>
    Array.isArray(answer) &&
    answer.some(
        (statement: unknown) =>
            typeof statement === "object" &&
            statement !== null &&
            Reflect.get(statement, "status") === "ERR" &&
            isTransactionConflict(readServerError(statement)),
    );

/** Whether a call was handed to the engine, for the `sent` of its timeout. */
interface Attempt {
    handed: boolean;
}

/** A call's own deadline, in milliseconds: none when it gives none, or one that is no length. */
const deadlineOf = (call: Transport.Call): number | undefined =>
    call.timeout === undefined
        ? undefined
        : Option.getOrUndefined(Option.map(Duration.fromInput(call.timeout), Duration.toMillis));

/**
 * Builds the transport and the capabilities of an open engine, in the scope that owns it. The
 * scope's closing ends them: see the module's comment for the order.
 */
export const shapesOf = (
    native: NativeEngine,
    left: Running = running(),
): Effect.Effect<EngineShapes, never, Scope.Scope> =>
    Effect.gen(function* () {
        const connection = Transport.connection();
        // Work that outlives one call, as the close of an abandoned stream, in a scope of its own,
        // which the layer's closing closes after it has ended every call waiting on the engine:
        // what such work waits on is counted when the close looks, and ended by it.
        const layerScope = yield* Scope.fork(yield* Effect.scope);
        const status = yield* SubscriptionRef.make<Transport.ConnectionStatus>("connected");
        const router = makeRouter();
        let open = true;
        let calls = 0;
        // How many steps wait on the engine now. One still waiting when the layer closes is one
        // the engine runs to its end, which the close ends for its caller and does not wait for.
        let waiting = 0;

        // Done when the layer starts to close: every call still waiting on the engine ends then
        // as `closed`, instead of waiting for the engine to finish it. The engine's own release
        // follows in the scope that opened it (`release`).
        const closing = yield* Deferred.make<void>();

        yield* Effect.addFinalizer(() =>
            Effect.andThen(
                Effect.sync(() => {
                    open = false;
                    if (waiting > 0) left.leave();
                }),
                Effect.andThen(
                    Deferred.succeed(closing, undefined),
                    Effect.andThen(
                        Scope.close(layerScope, Exit.void),
                        Effect.andThen(router.end, SubscriptionRef.set(status, "closed")),
                    ),
                ),
            ),
        );

        /** A step that waits on the engine, counted in `waiting` while it runs. */
        const counted = <A, E>(step: Effect.Effect<A, E>): Effect.Effect<A, E> =>
            Effect.acquireUseRelease(
                Effect.sync(() => {
                    waiting += 1;
                }),
                () => step,
                () =>
                    Effect.sync(() => {
                        waiting -= 1;
                    }),
            );

        /** A step that waits on the engine, ended as `closed` when the layer starts to close. */
        const untilClosed =
            (method: RpcMethod) =>
            <A, E>(step: Effect.Effect<A, E>): Effect.Effect<A, E | SurrealCallTerminatedError> =>
                Effect.raceFirst(
                    counted(step),
                    Effect.andThen(
                        Deferred.await(closing),
                        Effect.fail(new SurrealCallTerminatedError({ method, reason: "closed" })),
                    ),
                );

        /** The engine had the call; whether it ran is not known. */
        const lost =
            (method: RpcMethod) =>
            (rejection: NativeRejection): Effect.Effect<never, SurrealCallTerminatedError> =>
                Effect.andThen(
                    Effect.logDebug("the embedded engine rejected a call", rejection.cause),
                    Effect.fail(
                        new SurrealCallTerminatedError({
                            method,
                            reason: open ? "disconnected" : "closed",
                        }),
                    ),
                );

        const unavailable = new SurrealConnectionUnavailableError({ reason: "closed" });

        /**
         * The bytes of a call, made only while the engine is open, and only when the check the
         * call carries lets it go: the engine is handed the call in this same turn, so this is
         * the moment it is written (decision 33). A call the check refuses is never handed over.
         */
        const payloadOf = <W>(
            call: Transport.Call,
            recheck: (() => W | undefined) | undefined,
        ): Effect.Effect<Uint8Array, SurrealConnectionUnavailableError | SurrealEncodeError | W> =>
            Effect.suspend(
                (): Effect.Effect<
                    Uint8Array,
                    SurrealConnectionUnavailableError | SurrealEncodeError | W
                > => {
                    if (!open) return Effect.fail(unavailable);
                    const refused = recheck?.();
                    if (refused !== undefined) return Effect.fail(refused);
                    calls += 1;
                    return encode(wire(calls, call));
                },
            );

        /**
         * Bounds one step of a call by what is left of its deadline, which began at `started`:
         * one deadline for the whole call, however many steps it takes. At the deadline the call
         * fails, as sent once it was handed to the engine. No deadline bounds nothing.
         */
        const within =
            (deadline: number | undefined, started: number, attempt: Attempt) =>
            <A, E>(step: Effect.Effect<A, E>): Effect.Effect<A, E | TimedOut> =>
                deadline === undefined
                    ? step
                    : Effect.flatMap(Clock.currentTimeMillis, (now) =>
                          Effect.timeoutOrElse(step, {
                              duration: Duration.millis(Math.max(0, deadline - (now - started))),
                              orElse: () =>
                                  Effect.fail(
                                      attempt.handed
                                          ? new SurrealTimeoutError({ sent: true })
                                          : new SurrealTimeoutError({ sent: false }),
                                  ),
                          }),
                      );

        const copy = (value: unknown) => codec.decode<unknown>(codec.encode(value));
        const sessionView = yield* Transport.sessionLedger(copy);

        const send = <W = never>(
            call: Transport.Call,
            recheck?: () => W | undefined,
        ): Effect.Effect<unknown, EngineCallFailure | W> =>
            Effect.flatMap(Clock.currentTimeMillis, (started) => {
                const attempt: Attempt = { handed: false };
                return within(
                    deadlineOf(call),
                    started,
                    attempt,
                )(
                    payloadOf(call, recheck).pipe(
                        Effect.flatMap((payload) => {
                            attempt.handed = true;
                            const executed = Effect.catchTag(
                                native.execute(payload),
                                "NativeRejection",
                                lost(call.method),
                            );
                            const undo = compensationOf(call);
                            return untilClosed(call.method)(
                                undo === undefined ? executed : compensated(executed, undo),
                            );
                        }),
                        Effect.flatMap(answerOf),
                    ),
                );
            });

        /**
         * What undoes a call the engine answered after its caller stopped waiting (ruling 17), as
         * the WebSocket transport does: the call's own, or for a transaction begun late its
         * `cancel`, on the session it was begun on, and for a session attached late its `detach`.
         * A new call, sent once; the call itself is never sent again.
         */
        const compensationOf = (call: Transport.Call): Transport.Call["compensate"] => {
            if (call.compensate !== undefined) return call.compensate;
            const onSession = call.session === undefined ? {} : { session: call.session };
            if (call.method === "attach") {
                return () => ({ method: "detach", params: [], ...onSession });
            }
            if (call.method !== "begin") return undefined;
            // The transaction `begin`'s answer names, read as `transactionOf` reads it.
            return (answer) => {
                const uuid = uuidOf(answer);
                return uuid === undefined
                    ? undefined
                    : { method: "cancel", params: [uuid], ...onSession };
            };
        };

        /**
         * Hands the engine an undo, and again while it refuses it with a transaction conflict,
         * `undoAttempts` times in all. Any other answer ends it.
         */
        const sendUndo = (
            call: Transport.Call,
            left: number,
        ): Effect.Effect<unknown, EngineCallFailure> =>
            Effect.matchEffect(send(call), {
                onFailure: (error) =>
                    left > 1 && isTransactionConflict(error)
                        ? sendUndo(call, left - 1)
                        : Effect.fail(error),
                onSuccess: (answer) =>
                    left > 1 && refusedByConflict(answer)
                        ? sendUndo(call, left - 1)
                        : Effect.succeed(answer),
            });

        /**
         * The call that undoes a late answer, as the WebSocket transport's clean-ups are
         * (decision 21): within the clean-up limit, sent again only while the engine refuses it
         * with a transaction conflict, a bounded number of times, and a failure or a timeout is
         * logged as a warning, never tried again.
         */
        const undoOnce = (call: Transport.Call): Effect.Effect<void> =>
            Effect.ignore(
                Effect.timeoutOrElse(sendUndo(call, undoAttempts), {
                    duration: undoLimit,
                    orElse: () =>
                        Effect.logWarning(
                            `surrealdb: ${call.method} of a late answer timed out, and is not tried again`,
                        ),
                }),
                {
                    log: "Warn",
                    message: `surrealdb: ${call.method} of a late answer failed, and is not tried again`,
                },
            );

        /**
         * The engine's answer to a call that may make something on it. The engine is given the
         * call apart from its caller, in the layer's scope: a caller that stops waiting, at its
         * deadline or interrupted, leaves the engine to answer, and what that answer made is
         * undone, once. The layer's closing ends both, as it ends every call.
         */
        const compensated = <E>(
            executed: Effect.Effect<Uint8Array, E>,
            undo: NonNullable<Transport.Call["compensate"]>,
        ): Effect.Effect<Uint8Array, E> =>
            Effect.gen(function* () {
                const answered = yield* Deferred.make<Uint8Array, E>();
                // Counted until the engine answers, though its caller may stop waiting first.
                yield* Effect.forkIn(Deferred.into(counted(executed), answered), layerScope);
                return yield* Effect.onInterrupt(Deferred.await(answered), () =>
                    Effect.asVoid(
                        Effect.forkIn(
                            Deferred.await(answered).pipe(
                                Effect.flatMap(answerOf),
                                Effect.flatMap((answer) => {
                                    const next = undo(answer);
                                    return next === undefined ? Effect.void : undoOnce(next);
                                }),
                                Effect.ignore,
                            ),
                            layerScope,
                        ),
                    ),
                );
            });

        function request(
            call: Transport.CheckedCall,
        ): Effect.Effect<unknown, EngineCallFailure | SurrealUsageError>;
        function request(call: Transport.Call): Effect.Effect<unknown, EngineCallFailure>;
        function request(
            call: Transport.Call | Transport.CheckedCall,
        ): Effect.Effect<unknown, EngineCallFailure | SurrealUsageError> {
            const sent = "recheck" in call ? send(call, call.recheck) : send(call);
            // The engine holds the session; the transport keeps its view from the calls (N03).
            return sessionView.observe(call, sent);
        }

        function stream(
            call: Transport.CheckedCall,
        ): Stream.Stream<Transport.StreamChunk, EngineCallFailure | SurrealUsageError>;
        function stream(
            call: Transport.Call,
        ): Stream.Stream<Transport.StreamChunk, EngineCallFailure>;
        function stream(
            call: Transport.Call | Transport.CheckedCall,
        ): Stream.Stream<Transport.StreamChunk, EngineCallFailure | SurrealUsageError> {
            return Stream.flatMap(
                "recheck" in call ? frames(call, call.recheck) : frames(call),
                chunker(),
            );
        }

        const frames = <W = never>(
            call: Transport.Call,
            recheck?: () => W | undefined,
        ): Stream.Stream<unknown, EngineCallFailure | W> =>
            Stream.unwrap(
                Effect.gen(function* () {
                    // One deadline covers the stream: its opening and every pull of a frame. The
                    // engine runs a statement as it is pulled, so its time is the reader's too.
                    const started = yield* Clock.currentTimeMillis;
                    const attempt: Attempt = { handed: false };
                    const bounded = within(deadlineOf(call), started, attempt);
                    // A `query` asked for as a stream is the engine's `query_stream`.
                    const payload = yield* payloadOf(
                        call.method === "query" ? { ...call, method: "query_stream" } : call,
                        recheck,
                    );
                    attempt.handed = true;
                    const frames = yield* Effect.acquireRelease(
                        bounded(
                            untilClosed(call.method)(
                                Effect.catchTag(
                                    native.queryStream(payload),
                                    "NativeRejection",
                                    lost(call.method),
                                ),
                            ),
                        ),
                        // The engine's close of a stream waits for the statement it runs to
                        // finish, so a reader that stops early would wait for it too. The close is
                        // forked into the layer's scope: the reader goes at once, the engine is
                        // told, and closing the layer ends a close still waiting.
                        (opened) => Effect.asVoid(Effect.forkIn(counted(opened.close), layerScope)),
                    );
                    return Stream.unfold(undefined, () =>
                        bounded(
                            untilClosed(call.method)(
                                Effect.catchTag(frames.next, "NativeRejection", lost(call.method)),
                            ),
                        ).pipe(
                            Effect.flatMap((bytes) =>
                                bytes === null
                                    ? Effect.succeed(undefined)
                                    : Effect.map(
                                          decode(bytes),
                                          (frame) => [frame, undefined] as const,
                                      ),
                            ),
                        ),
                    );
                }),
            );

        // One fiber pulls the engine's notifications, in the layer's scope. When the engine sends
        // no more, or fails, every live stream ends with `disconnected` after what it holds.
        yield* Effect.forkScoped(
            Effect.gen(function* () {
                for (;;) {
                    const bytes = yield* native.notification;
                    if (bytes === null) return;
                    const payload = yield* Effect.option(decode(bytes));
                    const routed = payload._tag === "Some" ? routeOf(payload.value) : undefined;
                    if (routed === undefined) {
                        yield* Effect.logDebug("an engine notification names no live query");
                        continue;
                    }
                    yield* router.route(routed);
                }
            }).pipe(
                Effect.catchTag("NativeRejection", (rejection) =>
                    Effect.logDebug(
                        "the embedded engine stopped its notifications",
                        rejection.cause,
                    ),
                ),
                Effect.ensuring(router.end),
            ),
        );

        const unsupported = (feature: "transactions") =>
            new SurrealUnsupportedFeatureError({ feature, version: native.version });

        /**
         * The transaction id of `begin`'s answer, made only from a UUID: the answer, or text that
         * reads as one. Anything else is an answer the client cannot use, and fails here, so a
         * later `new Uuid` of the id, in `commit` or in a call's `txn`, cannot throw.
         */
        const transactionOf = (
            answer: unknown,
        ): Effect.Effect<TransactionId, SurrealProtocolError> => {
            const unexpected = new SurrealProtocolError({
                reason: "unexpected-answer",
                cause: answer,
            });
            if (!(answer instanceof Uuid) && typeof answer !== "string") {
                return Effect.fail(unexpected);
            }
            return Effect.try({
                try: () => {
                    const uuid = answer instanceof Uuid ? answer : new Uuid(answer);
                    // type assertion: the one place an engine's transaction id is made, from a UUID.
                    return uuid.toString() as TransactionId;
                },
                catch: () => unexpected,
            });
        };

        const transport: EngineShapes["transport"] = {
            connection,
            request,
            copy,
            session: sessionView.session,
            credentials: sessionView.credentials,
            supports: (feature) => versionSupports(native.version, feature),
            status: {
                current: SubscriptionRef.get(status),
                changes: SubscriptionRef.changes(status),
            },
        };

        const live: EngineShapes["live"] = {
            capability: "live",
            connection,
            notifications: router.notifications,
        };

        const sessions: EngineShapes["sessions"] = {
            capability: "sessions",
            connection,
            attach: Effect.suspend(() => {
                // type assertion: the one place an engine's session id is made, from a new UUID.
                const session = Uuid.v4().toString() as SessionId;
                return Effect.as(request({ method: "attach", params: [], session }), session);
            }),
            detach: (session) => Effect.asVoid(request({ method: "detach", params: [], session })),
        };

        const sessionOf = (session: SessionId | undefined) =>
            session === undefined ? {} : { session };

        function begin(
            session: SessionId | undefined,
            options: Transport.CheckedBeginOptions,
        ): Effect.Effect<TransactionId, EngineBeginFailure | SurrealUsageError>;
        function begin(
            session: SessionId | undefined,
            options?: Transport.BeginOptions,
        ): Effect.Effect<TransactionId, EngineBeginFailure>;
        function begin(
            session: SessionId | undefined,
            options: Transport.BeginOptions | Transport.CheckedBeginOptions = {},
        ): Effect.Effect<TransactionId, EngineBeginFailure | SurrealUsageError> {
            if (!versionSupports(native.version, "transactions")) {
                return Effect.fail(unsupported("transactions"));
            }
            const call: Transport.Call = {
                method: "begin",
                params: [],
                ...sessionOf(session),
                ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
            };
            return Effect.flatMap(
                "recheck" in options ? send(call, options.recheck) : send(call),
                transactionOf,
            );
        }

        const transactions: EngineShapes["transactions"] = {
            capability: "transactions",
            connection,
            begin,
            commit: (transaction, session) =>
                Effect.asVoid(
                    request({
                        method: "commit",
                        params: [new Uuid(transaction)],
                        ...sessionOf(session),
                    }),
                ),
            cancel: (transaction, session) =>
                Effect.asVoid(
                    request({
                        method: "cancel",
                        params: [new Uuid(transaction)],
                        ...sessionOf(session),
                    }),
                ),
        };

        const streaming: EngineShapes["streaming"] = {
            capability: "streaming",
            connection,
            stream,
        };

        /**
         * An import or an export, handed to the engine's own function as 2.2.2 handed it: only
         * while the engine is open and the check lets it go, under its one deadline. The engine
         * refuses one with the server's error as text, read as an internal error: an engine
         * gives no kind for it.
         */
        const transferred = <A>(
            run: () => Effect.Effect<A, NativeRejection>,
            request: Transport.EngineTransferRequest,
        ): Effect.Effect<A, Transport.EngineTransferFailure> =>
            Effect.suspend(() => {
                const attempt: Attempt = { handed: false };
                const handed: Effect.Effect<A, Transport.EngineTransferFailure> = Effect.suspend(
                    () => {
                        if (!open) return Effect.fail(unavailable);
                        const refused = request.recheck();
                        if (refused !== undefined) return Effect.fail(refused);
                        attempt.handed = true;
                        return Effect.catchTag(run(), "NativeRejection", (rejection) =>
                            Effect.fail(readServerError({ message: messageOf(rejection.cause) })),
                        );
                    },
                );
                return Effect.timeoutOrElse(handed, {
                    duration: request.timeout,
                    orElse: () =>
                        Effect.fail(
                            attempt.handed
                                ? new SurrealTimeoutError({ sent: true })
                                : new SurrealTimeoutError({ sent: false }),
                        ),
                });
            });

        const transfer: EngineShapes["transfer"] = {
            capability: "transfer",
            connection,
            via: {
                kind: "engine",
                import: (text, request) => transferred(() => native.import(text), request),
                export: (options, request) => transferred(() => native.export(options), request),
            },
        };

        return { transport, live, sessions, transactions, streaming, transfer };
    });

/**
 * The layer of an engine: `open` acquires the engine in the layer's scope, and releases it when
 * the scope closes, with `release` and the `Running` it is given. Its channels are exactly
 * `Transport.EngineTransportLayer`'s, which `typecheck/engines/layers.ts` asserts on the
 * implementation before any signature widens it.
 */
export const layer = (
    open: (left: Running) => Effect.Effect<NativeEngine, SurrealConnectError, Scope.Scope>,
) =>
    Layer.unwrap(
        Effect.suspend(() => {
            const left = running();
            return Effect.map(
                Effect.flatMap(open(left), (native) => shapesOf(native, left)),
                (shapes) =>
                    Layer.mergeAll(
                        Layer.succeed(SurrealTransport, shapes.transport),
                        Layer.succeed(Capability.Live, shapes.live),
                        Layer.succeed(Capability.Sessions, shapes.sessions),
                        Layer.succeed(Capability.Transactions, shapes.transactions),
                        Layer.succeed(Capability.Streaming, shapes.streaming),
                        Layer.succeed(Capability.Transfer, shapes.transfer),
                    ),
            );
        }),
    );

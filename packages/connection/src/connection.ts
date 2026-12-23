/**
 * One WebSocket connection as a synchronous whole: the life of every call (`machine.ts`), and,
 * for the open socket, its wire (`frames.ts`), its streams (`streams.ts`), its live router
 * (`live.ts`) and its heartbeat (`heartbeat.ts`), all driven by one `step`.
 *
 * It does no I/O, sets no timers and creates no Promises. Every input that depends on the time
 * carries it, and the one time the driver must wake at comes back as a `wake-at` command. What a
 * socket has is made when it opens and dropped when it ends, so nothing of one socket can be read
 * on the next. There is no module-level state.
 *
 * The driver's loop is the one decision 18 gives: step an input, apply its commands in order, then
 * take `next()` until it gives nothing, hand each write's bytes to `socket.send` once and report
 * the attempt. The machine frames each request itself, so the driver sends bytes and reads bytes:
 *
 * - A request that cannot be encoded is never offered. `next()` withdraws it, which the machine
 *   answers as not sent, and gives it back as `unwritable` with the codec's cause.
 * - A query the client allows to be streamed is sent as `query_stream` when the socket's server
 *   streams, and its frames come back as `chunk` commands. The call's `settle` is the end of the
 *   stream: a result when it ended, the server's error or a protocol fault when it failed,
 *   terminated when its socket ended first.
 * - A ping and a `query_cancel` are the machine's own calls, bound to their socket. The driver
 *   writes them like any other and never sees them settle.
 */
import type { SettleCommand, Ticket } from "./call.ts";
import {
    type CallError,
    type Codecs,
    dialectOf,
    type LiveNotification,
    openWire,
    type ProtocolFault,
    type StreamPayload,
    type Wire,
    type WireFormat,
    type WireValues,
} from "./frames.ts";
import {
    defaultHeartbeat,
    type Heartbeat,
    type HeartbeatConfig,
    type Instant,
    openHeartbeat,
    PING,
} from "./heartbeat.ts";
import type {
    CallId,
    Cancellation,
    CloseReason,
    CloseSocketCommand,
    Command,
    ConnectionMachine,
    Generation,
    HandshakeDone,
    HandshakeStep,
    Ignored,
    Input,
    LiveQueryId,
    MachineState,
    Phase,
    Registration,
    Reply,
    Request,
    Shutdown,
    SocketClosed,
    Step,
} from "./index.ts";
import {
    type BufferPolicy,
    type LiveIgnored,
    type LiveRouter,
    openLive,
    type Pull,
} from "./live.ts";
import { make } from "./machine.ts";
import { readQueryError } from "./server-errors.ts";
import {
    type Chunk,
    type FallbackCommand,
    openStreams,
    STREAM_METHOD,
    type StreamChoice,
    type StreamCommand,
    type Streams,
} from "./streams.ts";

// ---------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------

export interface ConnectionOptions {
    /** The codecs the client was configured with. The socket's subprotocol picks one. */
    readonly codecs: Codecs;
    /** The classes of `@surrealdb/sqon` the wire needs: pass the module itself. */
    readonly values: WireValues;
    /** Pings every 30 seconds, each answered within 10, unless configured. */
    readonly heartbeat?: HeartbeatConfig;
    /** The bound of the live notifications staged before their query's id is known. */
    readonly staging?: BufferPolicy<"sliding" | "dropping">;
    /**
     * Write a user call again on the next ready socket when the socket it was written to ended
     * before its answer (`MachineOptions`). `false` by default: it is terminated as sent. The
     * server may carry out a call written again twice. These are never written again: a call of a
     * transaction (`begin`, `commit`, `cancel`, or one that names a transaction), and one that
     * attaches or detaches a session, since what they act on ended with the socket; a call that
     * signs in, signs up, authenticates, refreshes, invalidates or revokes, since the restore of
     * the next socket authenticates it from what the session last had, and a token one carries
     * may be spent by then; a streamed query, whose reader may hold part of its answer; and a
     * call with a `compensate`, which made something on its socket.
     */
    readonly resendPending?: boolean;
}

/**
 * The methods whose call is never written again: what they act on ended with the socket, or the
 * restore of the next socket authenticates the session in their place.
 */
const neverResent: ReadonlySet<string> = new Set([
    "begin",
    "commit",
    "cancel",
    "attach",
    "detach",
    "signin",
    "signup",
    "authenticate",
    "refresh",
    "invalidate",
    "revoke",
]);

/** Whether a user call may be written again on the next socket (`resendPending`). */
const resendable = (request: Request): boolean =>
    request.txn === undefined && !neverResent.has(request.method);

// ---------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------

/**
 * The bytes of one call's frame, made for one socket: what the driver hands to `send`, once, and
 * reports with `send-attempted`. Only `next()` makes one, so a write cannot be made up, and a copy
 * of one, made with a spread, is not one.
 */
class WriteRecord<Owner> {
    readonly #connection: object;
    readonly #ticket: Ticket<Owner>;
    readonly kind = "write";
    readonly id: CallId<Owner>;
    /** The socket these bytes may be sent on, and no other. */
    readonly generation: Generation<Owner>;
    readonly bytes: Uint8Array;
    /** The call is sent as `query_stream`, and its answer comes as frames. */
    readonly streamed: boolean;

    constructor(connection: object, ticket: Ticket<Owner>, bytes: Uint8Array, streamed: boolean) {
        this.#connection = connection;
        this.#ticket = ticket;
        this.id = ticket.id;
        this.generation = ticket.generation;
        this.bytes = bytes;
        this.streamed = streamed;
        Object.freeze(this);
    }

    /** The ticket of this write, when it was made by `connection`. It reads a private field. */
    ticketFor(connection: object): Ticket<Owner> | undefined {
        return this.#connection === connection ? this.#ticket : undefined;
    }
}
export type Write<Owner = unknown> = WriteRecord<Owner>;

/**
 * A call whose frame could not be made. Nothing was handed to `send`: the call was withdrawn while
 * it waited, and the driver fails it with `cause`, the codec's own error.
 */
export interface Unwritable<Owner = unknown> {
    readonly kind: "unwritable";
    readonly id: CallId<Owner>;
    readonly sent: false;
    readonly cause: unknown;
}

/**
 * A call held to be written again (`resendPending`) whose frame could not be made for the new
 * socket. It was withdrawn; a socket that ended carried it, so its outcome there is not known, and
 * the driver fails it as terminated, with `cause`, the codec's own error.
 */
export interface Abandoned<Owner = unknown> {
    readonly kind: "abandoned";
    readonly id: CallId<Owner>;
    readonly sent: true;
    readonly cause: unknown;
}

// ---------------------------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------------------------

/** A socket opened, on the subprotocol the server picked, at `at`. */
export interface Opened {
    readonly kind: "socket-opened";
    /** The subprotocol the server picked; the empty text when it picked none. */
    readonly protocol: string;
    readonly at: Instant;
}

/**
 * The driver handed this write's bytes to `socket.send` once, at `at`. `threw` says whether `send`
 * threw. Only this input makes a call written, and it makes one.
 */
export interface WriteAttempted<Owner = unknown> {
    readonly kind: "send-attempted";
    readonly write: Write<Owner>;
    readonly threw: boolean;
    readonly at: Instant;
}

/** One message from the socket, as the socket gave it. */
export interface FrameReceived<Owner = unknown> {
    readonly kind: "frame";
    readonly generation: Generation<Owner>;
    readonly data: unknown;
    readonly at: Instant;
}

/** The server pinged this socket, which proves it alive. */
export interface Alive<Owner = unknown> {
    readonly kind: "alive";
    readonly generation: Generation<Owner>;
    readonly at: Instant;
}

/** The driver woke at `at`, as a `wake-at` asked or not. */
export interface Tick {
    readonly kind: "tick";
    readonly at: Instant;
}

/**
 * A reader for the live query `id`, which was registered on this socket. What was staged for it
 * is buffered first, under its policy.
 */
export interface LiveSubscribe<Owner = unknown> {
    readonly kind: "live-subscribe";
    readonly generation: Generation<Owner>;
    readonly id: LiveQueryId;
    readonly policy: BufferPolicy;
}

/** The reader of `id` left. Killing the query on the server is the client's. */
export interface LiveLeave<Owner = unknown> {
    readonly kind: "live-leave";
    readonly generation: Generation<Owner>;
    readonly id: LiveQueryId;
}

/** The inputs each phase accepts. An input that arrives in another phase is ignored. */
export interface ConnectionInputByPhase<Owner = unknown> {
    readonly connecting: Opened | LiveLeave<Owner> | Shutdown;
    readonly handshaking:
        | WriteAttempted<Owner>
        | HandshakeDone<Owner>
        | FrameReceived<Owner>
        | Alive<Owner>
        | Tick
        | LiveSubscribe<Owner>
        | LiveLeave<Owner>
        | SocketClosed<Owner>
        | Shutdown;
    readonly ready:
        | WriteAttempted<Owner>
        | FrameReceived<Owner>
        | Alive<Owner>
        | Tick
        | LiveSubscribe<Owner>
        | LiveLeave<Owner>
        | SocketClosed<Owner>
        | Shutdown;
    readonly closed: never;
}
export type ConnectionInputIn<P extends Phase, Owner = unknown> = ConnectionInputByPhase<Owner>[P];
export type ConnectionInput<Owner = unknown> = ConnectionInputIn<Phase, Owner>;

// ---------------------------------------------------------------------------------------------
// Commands and answers
// ---------------------------------------------------------------------------------------------

/** Call `tick` at this instant. It replaces any earlier wake: there is one at a time. */
export interface WakeAt {
    readonly kind: "wake-at";
    readonly at: Instant;
}

/** A piece of a streamed answer, for the reader of the call `id`. */
export interface ChunkCommand<Owner = unknown> {
    readonly kind: "chunk";
    readonly id: CallId<Owner>;
    readonly chunk: Chunk;
}

/** The reader of `id` on this socket has something to pull. Sent once until it pulls. */
export interface LiveReadyCommand<Owner = unknown> {
    readonly kind: "live-ready";
    readonly generation: Generation<Owner>;
    readonly id: LiveQueryId;
}

/** A message on this socket named no call and could not be read. */
export interface FrameFaultCommand<Owner = unknown> {
    readonly kind: "frame-fault";
    readonly generation: Generation<Owner>;
    readonly fault: ProtocolFault;
}

/**
 * What the driver must do, in order, in the same turn.
 *
 * - `settle`: a call ended. Its server error is read by kind (`CallError`). The machine's own
 *   calls are never settled to the driver.
 * - `close-socket`: close this socket now. The machine has already ended it.
 * - `wake-at`: call `tick` then.
 * - `chunk`: a piece of a streamed answer.
 * - `fallback`: the server refused to stream this query before any frame, so it never ran. The
 *   call's `settle`, with the refusal, follows: the driver may ask for it again as a `query`.
 * - `live-ready`: a live reader has something to pull.
 * - `frame-fault`: a message that names nothing could not be read.
 */
export type ConnectionCommand<Owner = unknown> =
    | SettleCommand<Owner, CallError>
    | CloseSocketCommand<Owner>
    | WakeAt
    | ChunkCommand<Owner>
    | FallbackCommand<Owner>
    | LiveReadyCommand<Owner>
    | FrameFaultCommand<Owner>;

/** Why an input was ignored: the machine's reasons, and the live router's. */
export type ConnectionIgnored = Ignored | Exclude<LiveIgnored, "left" | "over">;

/** The answer to a step. An input that is ignored says why and changes nothing. */
export type ConnectionStep<Owner = unknown> =
    | { readonly accepted: true; readonly commands: ReadonlyArray<ConnectionCommand<Owner>> }
    | { readonly accepted: false; readonly ignored: ConnectionIgnored };

/** How a user call may be sent. */
export interface UserCallOptions {
    /**
     * The call is a query that may be streamed: it is sent as `query_stream` when the socket's
     * server streams and the choice allows it (`streams.ts`), and as itself otherwise.
     */
    readonly stream?: StreamChoice;
    /**
     * The clean-up of what the call makes on the server. A call withdrawn after it was written
     * keeps its route on its socket: when its answer comes anyway, a successful one is given to
     * this, and the request it returns is sent once, as a new call of the machine's own, whose
     * answer is not settled to anyone. The obligation ends with that answer, or with the socket.
     * A call withdrawn before it was written is forgotten, and this is never called.
     */
    readonly compensate?: Compensate;
}

/** The request that undoes what a call's answer says it made, or nothing to undo. Pure. */
export type Compensate = (answer: unknown) => Request | undefined;

export interface Connection<Owner = unknown> {
    /** The phase, and the generation of the socket if there is one. */
    readonly state: MachineState<Owner>;
    /** The format of the open socket's wire, when a socket is open. */
    readonly format: WireFormat | undefined;
    /** Registers a user call. It waits until the machine is ready and its turn comes. */
    register(
        origin: "user",
        request: Request,
        options?: UserCallOptions,
    ): Registration<Owner, "user">;
    /** Registers a call of one step of the handshake of the socket of `generation`. */
    register(
        origin: "internal",
        request: Request,
        generation: Generation<Owner>,
        step: HandshakeStep,
    ): Registration<Owner, "internal">;
    /**
     * Withdraws a call, and says at once whether it had been written. A streamed query that was
     * written is cancelled on its socket with `query_cancel`, once. `unread` says the call was
     * settled with a result its caller will not read, as when its answer and the end of its wait
     * came in one turn: what that result made is owned by nobody, so a call that carries a
     * `compensate` is undone on its socket, once, as a late answer is.
     */
    cancel(id: CallId<Owner>, unread?: "unread"): Cancellation<Owner>;
    /**
     * The write of the next call to send on the open socket, or nothing when none is due. The
     * same write until a `send-attempted` input uses it, or the call is withdrawn. A call whose
     * frame cannot be made is withdrawn and given back as `unwritable`, or as `abandoned` when it
     * was held to be written again (`resendPending`).
     */
    next(): Write<Owner> | Unwritable<Owner> | Abandoned<Owner> | undefined;
    /** What the reader of `id` on the socket of `generation` has to take. */
    pull(generation: Generation<Owner>, id: LiveQueryId): Pull;
    /** Takes one input and returns the commands it causes. */
    step(input: ConnectionInput<Owner>): ConnectionStep<Owner>;
}

// ---------------------------------------------------------------------------------------------
// The connection
// ---------------------------------------------------------------------------------------------

/** What one socket has. Made when it opens, dropped when it ends. */
interface Socket<Owner> {
    readonly generation: Generation<Owner>;
    readonly wire: Wire<Owner>;
    readonly streams: Streams<Owner>;
    readonly live: LiveRouter;
    readonly heartbeat: Heartbeat<Owner>;
    /** The calls withdrawn after they were written whose late answer is to be compensated. */
    readonly late: Map<CallId<Owner>, Compensate>;
}

/** What a call of the machine's own is for. */
type Own = "ping" | "cancel" | "compensate";

/**
 * How many times a clean-up is sent, at most, while the server refuses it with a transaction
 * conflict. A refused clean-up did nothing, so sending it again cannot do it twice; any other
 * answer, and the last refusal, ends it (decision 21: bounded).
 */
export const CLEANUP_ATTEMPTS = 3;

/** Whether an error the server sent is a transaction conflict: by its kind, never its message. */
const isConflict = (error: CallError | undefined): boolean =>
    error !== undefined &&
    error.source === "server" &&
    error.kind === "Query" &&
    error.details?.kind === "TransactionConflict";

/** Makes a connection in the `connecting` phase. Only `withConnection` calls it. */
export const makeConnection = <Owner>(options: ConnectionOptions): Connection<Owner> => {
    const core: ConnectionMachine<Owner, CallError> = make<Owner, CallError>(
        options.resendPending === true ? { resend: resendable } : {},
    );
    const config = options.heartbeat ?? defaultHeartbeat();
    /** The identity of this connection, which every write it makes holds. */
    const self = Object.freeze({});
    let socket: Socket<Owner> | undefined;
    /** Routers of sockets that ended, kept until each of their readers has pulled its end. */
    const retired = new Map<Generation<Owner>, LiveRouter>();
    /** The user calls that may be streamed, until they are written or withdrawn. */
    const streamable = new Map<CallId<Owner>, StreamChoice>();
    /** The machine's own calls, which are never settled to the driver. */
    const own = new Map<CallId<Owner>, Own>();
    /** The request of each clean-up in flight, its socket, and how many times it was sent. */
    const cleanups = new Map<
        CallId<Owner>,
        {
            readonly request: Request;
            readonly generation: Generation<Owner>;
            readonly attempt: number;
        }
    >();
    /** The clean-up of each user call that has one, until it settles or is withdrawn. */
    const compensations = new Map<CallId<Owner>, Compensate>();
    // The calls settled with a result that carry a clean-up, until they are withdrawn: one
    // withdrawn unread is undone on the socket that answered it.
    const answered = new Map<
        CallId<Owner>,
        { readonly generation: Generation<Owner>; readonly undo: Request | undefined }
    >();
    /** The write offered last, until it is used or its call is withdrawn. */
    let pending: Write<Owner> | undefined;

    const ignored = (why: ConnectionIgnored): ConnectionStep<Owner> =>
        Object.freeze({ accepted: false, ignored: why });
    const accepted = (commands: ReadonlyArray<ConnectionCommand<Owner>>): ConnectionStep<Owner> =>
        Object.freeze({ accepted: true, commands: Object.freeze(commands) });

    /** Why an input that names a socket is not for the open one. */
    const notOpen = (): ConnectionStep<Owner> => {
        const phase = core.state.phase;
        return ignored(phase === "handshaking" || phase === "ready" ? "generation" : "phase");
    };

    const openSocket = (generation: Generation<Owner>): Socket<Owner> | undefined =>
        socket !== undefined && socket.generation === generation ? socket : undefined;

    /** Registers a call of the machine's own on the open socket. */
    const registerOwn = (purpose: Own, request: Request, generation: Generation<Owner>): void => {
        const made = core.register("socket", request, generation);
        if (made.accepted) own.set(made.id, purpose);
    };

    /** Registers a clean-up on its socket, as the attempt-th time it is sent. */
    const registerCleanup = (
        request: Request,
        generation: Generation<Owner>,
        attempt = 1,
    ): void => {
        const made = core.register("socket", request, generation);
        if (!made.accepted) return;
        own.set(made.id, "compensate");
        cleanups.set(made.id, { request, generation, attempt });
    };

    /**
     * Whether a clean-up's answer is the server's refusal by a transaction conflict: as an error
     * of the call, or as the error of a statement of a query's answer.
     */
    const refusedByConflict = (outcome: SettleCommand<Owner, CallError>["outcome"]): boolean => {
        if (outcome.kind === "server-error") return isConflict(outcome.error);
        if (outcome.kind !== "result" || !Array.isArray(outcome.value)) return false;
        return outcome.value.some((statement: unknown) =>
            isConflict(readQueryError(options.values, statement)),
        );
    };

    /**
     * Ends what the open socket has, when the machine no longer has it: the live readers are told
     * after what they have buffered, the streams are dropped (their calls were settled by the
     * machine), and the heartbeat stops.
     */
    const retireIfGone = (out: Array<ConnectionCommand<Owner>>): void => {
        if (socket === undefined) return;
        const state = core.state;
        if (
            (state.phase === "handshaking" || state.phase === "ready") &&
            state.generation === socket.generation
        )
            return;
        const ended = socket;
        socket = undefined;
        pending = undefined;
        answered.clear();
        ended.streams.end("disconnected");
        const told = ended.live.end();
        if (told.accepted)
            for (const ready of told.commands)
                out.push(
                    Object.freeze({
                        kind: "live-ready",
                        generation: ended.generation,
                        id: ready.id,
                    }),
                );
        if (!ended.live.idle) retired.set(ended.generation, ended.live);
    };

    /** A settle of one of the machine's own calls: a ping's answer goes to the heartbeat. */
    const ownSettled = (
        command: SettleCommand<Owner, CallError>,
        purpose: Own,
        at: Instant | undefined,
        out: Array<ConnectionCommand<Owner>>,
    ): void => {
        own.delete(command.id);
        const cleanup = cleanups.get(command.id);
        cleanups.delete(command.id);
        // A clean-up the server refused with a conflict is sent again on its socket, a bounded
        // number of times. One whose socket ended went with it.
        if (
            cleanup !== undefined &&
            cleanup.attempt < CLEANUP_ATTEMPTS &&
            openSocket(cleanup.generation) !== undefined &&
            refusedByConflict(command.outcome)
        ) {
            registerCleanup(cleanup.request, cleanup.generation, cleanup.attempt + 1);
            return;
        }
        if (purpose !== "ping" || socket === undefined || at === undefined) return;
        const outcome = command.outcome;
        if (outcome.kind !== "result" && outcome.kind !== "server-error") return;
        beat(socket.heartbeat.answered(command.id, outcome.kind === "result", at), out);
    };

    /** The commands of the machine, onto `out`, with its own calls taken out. */
    const fromCore = (
        commands: ReadonlyArray<Command<Owner, CallError>>,
        at: Instant | undefined,
        out: Array<ConnectionCommand<Owner>>,
    ): void => {
        for (const command of commands) {
            if (command.kind === "close-socket") {
                out.push(command);
                continue;
            }
            streamable.delete(command.id);
            const owed = compensations.get(command.id);
            compensations.delete(command.id);
            if (owed !== undefined && command.outcome.kind === "result" && socket !== undefined)
                answered.set(command.id, {
                    generation: socket.generation,
                    undo: owed(command.outcome.value),
                });
            const purpose = own.get(command.id);
            if (purpose !== undefined) {
                ownSettled(command, purpose, at, out);
                continue;
            }
            // The server's version decides whether this socket streams.
            if (
                command.passed?.step === "version" &&
                command.outcome.kind === "result" &&
                typeof command.outcome.value === "string"
            )
                socket?.streams.version(command.outcome.value);
            out.push(command);
        }
        retireIfGone(out);
    };

    /** Steps the machine, and gives its answer as the connection's. */
    const stepCore = (
        input: Input<Owner, CallError>,
        at: Instant | undefined,
        out: Array<ConnectionCommand<Owner>> = [],
    ): ConnectionStep<Owner> => {
        const step: Step<Owner, CallError> = core.step(input);
        if (!step.accepted) return ignored(step.ignored);
        fromCore(step.commands, at, out);
        return accepted(out);
    };

    /**
     * The open socket ends because the machine says so: a ping had no answer in time, or the
     * server failed one. The driver is told to close it first, then every call of it is ended.
     */
    const kill = (reason: CloseReason, out: Array<ConnectionCommand<Owner>>): void => {
        if (socket === undefined) return;
        const generation = socket.generation;
        out.push(Object.freeze({ kind: "close-socket", generation, reason }));
        const step = core.step({ kind: "socket-closed", generation });
        if (step.accepted) fromCore(step.commands, undefined, out);
    };

    /** What the heartbeat asks for, onto `out`. */
    const beat = (
        step: ReturnType<Heartbeat<Owner>["tick"]>,
        out: Array<ConnectionCommand<Owner>>,
    ): void => {
        if (!step.accepted) return;
        for (const command of step.commands) {
            switch (command.kind) {
                case "ping":
                    registerOwn("ping", PING, command.generation);
                    break;
                case "wake-at":
                    out.push(Object.freeze({ kind: "wake-at", at: command.at }));
                    break;
                case "close-socket":
                    kill(command.reason, out);
                    return;
            }
        }
    };

    /** Ends a streamed call in the machine with what its stream came to. */
    const endStream = (
        generation: Generation<Owner>,
        id: CallId<Owner>,
        reply: Reply<CallError>,
        out: Array<ConnectionCommand<Owner>>,
    ): void => {
        // A reader that left withdrew the call already: the machine no longer holds it.
        const step = core.step({ kind: "reply", generation, id, reply });
        if (step.accepted) fromCore(step.commands, undefined, out);
    };

    /** The commands of the streams, onto `out`. */
    const fromStreams = (
        open: Socket<Owner>,
        commands: ReadonlyArray<StreamCommand<Owner>>,
        payload: StreamPayload | undefined,
        out: Array<ConnectionCommand<Owner>>,
    ): void => {
        for (const command of commands) {
            switch (command.kind) {
                case "chunk":
                    out.push(
                        Object.freeze({ kind: "chunk", id: command.id, chunk: command.chunk }),
                    );
                    break;
                case "stream-end":
                    endStream(open.generation, command.id, { ok: true, value: undefined }, out);
                    break;
                case "stream-fail": {
                    const failure = command.failure;
                    // A stream whose socket ended was terminated by the machine already.
                    if (failure.kind === "terminated") break;
                    const error: CallError =
                        failure.kind === "server"
                            ? failure.error
                            : { source: "protocol", reason: failure.reason, cause: failure.cause };
                    endStream(open.generation, command.id, { ok: false, error }, out);
                    break;
                }
                case "fallback":
                    out.push(command);
                    // Made only from a refusal before any frame, which the payload holds.
                    if (payload?.kind === "refused")
                        endStream(
                            open.generation,
                            command.id,
                            { ok: false, error: payload.error },
                            out,
                        );
                    break;
                case "cancel":
                    registerOwn("cancel", command.request, command.generation);
                    break;
            }
        }
    };

    const onFrame = (input: FrameReceived<Owner>): ConnectionStep<Owner> => {
        const open = openSocket(input.generation);
        if (open === undefined) return notOpen();
        const received = open.wire.read(input.data);
        const out: Array<ConnectionCommand<Owner>> = [];
        switch (received.kind) {
            case "reply": {
                // The late answer of a withdrawn call is compensated, once, and goes no further.
                const owed = open.late.get(received.id);
                if (owed !== undefined) {
                    open.late.delete(received.id);
                    const undo = received.answer.ok ? owed(received.answer.value) : undefined;
                    if (undo !== undefined) registerCleanup(undo, open.generation);
                    return accepted(out);
                }
                return stepCore(
                    {
                        kind: "reply",
                        generation: open.generation,
                        id: received.id,
                        reply: received.answer,
                    },
                    input.at,
                    out,
                );
            }
            case "stream": {
                const step = open.streams.receive(received.id, received.payload, received.last);
                if (!step.accepted) return ignored("unknown-call");
                fromStreams(open, step.commands, received.payload, out);
                return accepted(out);
            }
            case "live":
                return accepted(delivered(open, received.notification));
            case "unknown-call":
                return ignored("unknown-call");
            case "fault":
                out.push(
                    Object.freeze({
                        kind: "frame-fault",
                        generation: open.generation,
                        fault: received.fault,
                    }),
                );
                return accepted(out);
        }
    };

    const delivered = (
        open: Socket<Owner>,
        notification: LiveNotification,
    ): Array<ConnectionCommand<Owner>> => {
        const step = open.live.deliver(notification);
        const out: Array<ConnectionCommand<Owner>> = [];
        if (step.accepted)
            for (const ready of step.commands)
                out.push(
                    Object.freeze({
                        kind: "live-ready",
                        generation: open.generation,
                        id: ready.id,
                    }),
                );
        return out;
    };

    const onAttempt = (input: WriteAttempted<Owner>): ConnectionStep<Owner> => {
        const ticket = input.write instanceof WriteRecord ? input.write.ticketFor(self) : undefined;
        if (ticket === undefined || pending !== input.write) return ignored("ticket");
        const open = socket;
        // A streamed query is never written again: its reader may hold part of its answer.
        const step = core.step({
            kind: "send-attempted",
            ticket,
            threw: input.threw,
            // A stream's reader may hold part of its answer, and a compensated call made
            // something on its socket: neither is written again.
            once: input.write.streamed || compensations.has(ticket.id),
        });
        if (!step.accepted) return ignored(step.ignored);
        pending = undefined;
        const out: Array<ConnectionCommand<Owner>> = [];
        const choice = streamable.get(ticket.id);
        streamable.delete(ticket.id);
        if (!input.threw && open !== undefined) {
            if (input.write.streamed) open.streams.open(ticket.id, choice?.requested ?? false);
            if (own.get(ticket.id) === "ping") beat(open.heartbeat.sent(ticket.id, input.at), out);
        }
        fromCore(step.commands, input.at, out);
        return accepted(out);
    };

    const onOpened = (input: Opened): ConnectionStep<Owner> => {
        const step = core.step({ kind: "socket-opened" });
        if (!step.accepted) return ignored(step.ignored);
        const state = core.state;
        if (state.phase !== "handshaking") return accepted([]);
        const generation = state.generation;
        const started = openHeartbeat<Owner>({ generation, config, now: input.at });
        socket = {
            generation,
            wire: openWire<Owner>({
                dialect: dialectOf(options.codecs, input.protocol),
                values: options.values,
            }),
            streams: openStreams<Owner>({ generation, values: options.values }),
            live: openLive(options.staging === undefined ? {} : { staging: options.staging }),
            heartbeat: started.heartbeat,
            late: new Map(),
        };
        const out: Array<ConnectionCommand<Owner>> = [];
        beat({ accepted: true, commands: started.commands }, out);
        return accepted(out);
    };

    const routerOf = (generation: Generation<Owner>): LiveRouter | undefined =>
        openSocket(generation)?.live ?? retired.get(generation);

    const step = (input: ConnectionInput<Owner>): ConnectionStep<Owner> => {
        switch (input.kind) {
            case "socket-opened":
                return onOpened(input);
            case "send-attempted":
                return onAttempt(input);
            case "frame":
                return onFrame(input);
            case "handshake-done":
                return stepCore(input, undefined);
            case "socket-closed":
                return stepCore(input, undefined);
            case "shutdown":
                streamable.clear();
                compensations.clear();
                answered.clear();
                cleanups.clear();
                return stepCore(input, undefined);
            case "tick": {
                if (socket === undefined) return ignored("phase");
                const out: Array<ConnectionCommand<Owner>> = [];
                beat(socket.heartbeat.tick(input.at), out);
                return accepted(out);
            }
            case "alive": {
                const open = openSocket(input.generation);
                if (open === undefined) return notOpen();
                const out: Array<ConnectionCommand<Owner>> = [];
                beat(open.heartbeat.alive(input.at), out);
                return accepted(out);
            }
            case "live-subscribe": {
                const open = openSocket(input.generation);
                if (open === undefined) return notOpen();
                const subscribed = open.live.subscribe(input.id, input.policy);
                if (!subscribed.accepted) return liveIgnored(subscribed.ignored);
                return accepted(
                    subscribed.commands.map((ready) =>
                        Object.freeze({
                            kind: "live-ready",
                            generation: open.generation,
                            id: ready.id,
                        } as const),
                    ),
                );
            }
            case "live-leave": {
                if (core.state.phase === "closed") return ignored("phase");
                const router = routerOf(input.generation);
                if (router === undefined) return ignored("generation");
                const left = router.leave(input.id);
                if (!left.accepted) return liveIgnored(left.ignored);
                if (router.idle) retired.delete(input.generation);
                return accepted([]);
            }
        }
    };

    const liveIgnored = (why: LiveIgnored): ConnectionStep<Owner> =>
        ignored(why === "left" || why === "over" ? "unknown-reader" : why);

    /** The write of the call the machine offers, made once for its socket. */
    const next = (): Write<Owner> | Unwritable<Owner> | Abandoned<Owner> | undefined => {
        for (;;) {
            const ticket = core.next();
            if (ticket === undefined) return undefined;
            const open = openSocket(ticket.generation);
            if (open === undefined) return undefined;
            if (pending !== undefined && pending.id === ticket.id) {
                // The same call, offered again under a new ticket after the phase moved on: its
                // frame was made already, and is not made twice.
                if (pending.ticketFor(self) !== ticket)
                    pending = new WriteRecord(self, ticket, pending.bytes, pending.streamed);
                return pending;
            }
            const choice = ticket.origin === "user" ? streamable.get(ticket.id) : undefined;
            const streamed = choice !== undefined && open.streams.choose(choice) === "stream";
            const request: Request = streamed
                ? { ...ticket.request, method: STREAM_METHOD }
                : ticket.request;
            const framed = open.wire.frame(ticket.id, request, streamed ? "frames" : "reply");
            if (framed.ok) {
                pending = new WriteRecord(self, ticket, framed.bytes, streamed);
                return pending;
            }
            // Nothing was handed to `send`: the call is withdrawn while it waits, and the machine
            // says it was not sent.
            const withdrawn = core.cancel(ticket.id);
            streamable.delete(ticket.id);
            compensations.delete(ticket.id);
            if (own.delete(ticket.id)) continue;
            const cause = framed.reason === "encode" ? framed.cause : framed.reason;
            if (withdrawn.was === "written")
                return Object.freeze({
                    kind: "abandoned",
                    id: ticket.id,
                    sent: true as const,
                    cause,
                });
            if (withdrawn.was !== "waiting") continue;
            return Object.freeze({
                kind: "unwritable",
                id: ticket.id,
                sent: false as const,
                cause,
            });
        }
    };

    function register(
        origin: "user",
        request: Request,
        options?: UserCallOptions,
    ): Registration<Owner, "user">;
    function register(
        origin: "internal",
        request: Request,
        generation: Generation<Owner>,
        step: HandshakeStep,
    ): Registration<Owner, "internal">;
    function register(
        ...call:
            | readonly ["user", Request, (UserCallOptions | undefined)?]
            | readonly ["internal", Request, Generation<Owner>, HandshakeStep]
    ): Registration<Owner> {
        if (call[0] === "internal") return core.register("internal", call[1], call[2], call[3]);
        const made = core.register("user", call[1]);
        const choice = call[2]?.stream;
        if (made.accepted && choice !== undefined) streamable.set(made.id, choice);
        const compensate = call[2]?.compensate;
        if (made.accepted && compensate !== undefined) compensations.set(made.id, compensate);
        return made;
    }

    const cancel = (id: CallId<Owner>, unread?: "unread"): Cancellation<Owner> => {
        const answer = core.cancel(id);
        streamable.delete(id);
        const compensate = compensations.get(id);
        compensations.delete(id);
        const made = answered.get(id);
        answered.delete(id);
        if (pending?.id === id) pending = undefined;
        if (answer.was === "settled") {
            // A result nobody will read is undone only on the socket that made it: what a socket
            // made ends with it.
            if (
                unread === "unread" &&
                made?.undo !== undefined &&
                openSocket(made.generation) !== undefined
            )
                registerCleanup(made.undo, made.generation);
            return answer;
        }
        const open = socket;
        if (open === undefined) return answer;
        if (answer.was === "written" && answer.generation === open.generation) {
            // A stream still read is cancelled on its socket; its frames are discarded until the
            // last. Any other call is forgotten by the wire, so a late answer is ignored.
            const left = open.streams.leave(id);
            if (left.accepted) {
                for (const command of left.commands)
                    if (command.kind === "cancel")
                        registerOwn("cancel", command.request, command.generation);
                return answer;
            }
            // A call that may have made something keeps its route, so its late answer is
            // compensated instead of dropped.
            if (compensate !== undefined) {
                open.late.set(id, compensate);
                return answer;
            }
        }
        open.wire.forget(id);
        return answer;
    };

    const pull = (generation: Generation<Owner>, id: LiveQueryId): Pull => {
        const router = routerOf(generation);
        if (router === undefined) return Object.freeze({ kind: "unknown" });
        const pulled = router.pull(id);
        if (router.idle) retired.delete(generation);
        return pulled;
    };

    return {
        get state() {
            return core.state;
        },
        get format() {
            return socket?.wire.format;
        },
        register,
        cancel,
        next,
        pull,
        step,
    };
};

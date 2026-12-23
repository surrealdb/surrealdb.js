/**
 * `@surrealdb/connection`: one WebSocket connection to SurrealDB as a synchronous state machine.
 *
 * This file is the machine's contract. The machine takes an input and returns commands. It does
 * no I/O, sets no timers and creates no Promises. It imports nothing from Effect.
 *
 * Settled here: the life of a call, the send boundary, the evidence that ends the handshake, and
 * the owner every value of a machine carries. `withConnection` makes the whole connection, whose
 * one `step` also drives request framing and response routing (`frames.ts`), the reader of the
 * server's errors (`server-errors.ts`), streamed query frames (`streams.ts`), live notifications
 * (`live.ts`) and the heartbeat (`heartbeat.ts`). `withMachine` makes the life of calls alone,
 * for a driver that frames and reads itself.
 */
import type { Passed, SettleCommand, Ticket } from "./call.ts";
import { type Connection, type ConnectionOptions, makeConnection } from "./connection.ts";
import { make } from "./machine.ts";

export type {
    Call,
    CallState,
    Gate,
    MachineOwner,
    Passed,
    ResentCall,
    SettleCommand,
    Ticket,
    UserWaiting,
    Waiting,
    WaitingCall,
    Written,
    WrittenCall,
} from "./call.ts";
export {
    abandoned,
    again,
    answered,
    attempt,
    offer,
    terminated,
    unavailable,
    withdrawWaiting,
    withdrawWritten,
} from "./call.ts";
export type {
    Abandoned,
    Alive,
    ChunkCommand,
    Compensate,
    Connection,
    ConnectionCommand,
    ConnectionIgnored,
    ConnectionInput,
    ConnectionInputByPhase,
    ConnectionInputIn,
    ConnectionOptions,
    ConnectionStep,
    FrameFaultCommand,
    FrameReceived,
    LiveLeave,
    LiveReadyCommand,
    LiveSubscribe,
    Opened,
    Tick,
    Unwritable,
    UserCallOptions,
    WakeAt,
    Write,
    WriteAttempted,
} from "./connection.ts";
export { CLEANUP_ATTEMPTS } from "./connection.ts";
export * from "./frames.ts";
export * from "./heartbeat.ts";
export * from "./live.ts";
export * from "./server-errors.ts";
export * from "./streams.ts";

/**
 * Runs `use` with a new machine. The machine's owner is a type parameter of `use`, so only `use`
 * can name it: an id, a generation, a ticket or evidence of this machine fits no other, and none
 * of them, nor the machine, can be `use`'s answer. Call it inside the effect that runs one
 * connection, so that each connection has its own machine.
 */
export const withMachine = <A>(
    use: <Owner>(machine: ConnectionMachine<Owner>) => A,
    options?: MachineOptions,
): A => use(make(options));

/**
 * How a machine treats a user call written to a ready socket that ended. Without `resend`, the
 * default, it is terminated as sent, and never written again (decision 17). With `resend`, each
 * such call whose request `resend` allows, and that was not written in a form that is never sent
 * twice (`SendAttempted.once`), waits to be written again on the next ready socket, in the order
 * it was written, ahead of the calls that never had their attempt. The server may then carry it
 * out twice. A call of the handshake, and one bound to a socket, are never written again.
 */
export interface MachineOptions {
    readonly resend?: ((request: Request) => boolean) | undefined;
}

/**
 * Runs `use` with a new connection: the machine of one WebSocket connection as a whole, which
 * frames, reads, routes and keeps the heartbeat in its one `step`. Its owner is a type parameter
 * of `use`, as with `withMachine`.
 */
export const withConnection = <A>(
    options: ConnectionOptions,
    use: <Owner>(connection: Connection<Owner>) => A,
): A => use(makeConnection(options));

// ---------------------------------------------------------------------------------------------
// Owners. Every value a machine makes carries the type of its machine.
// ---------------------------------------------------------------------------------------------

declare const owned: unique symbol;

/** Ties a value to one machine. Invariant, so the value of one machine fits no other. */
export interface Owned<in out Owner> {
    readonly [owned]: (owner: Owner) => Owner;
}

// ---------------------------------------------------------------------------------------------
// Ids. Every id is its own type, so one cannot be passed for another.
// ---------------------------------------------------------------------------------------------

/**
 * The key of a sealed id. It is declared here and never exported, so nothing outside this package
 * can name it, and no brand constructor from elsewhere can make a sealed id.
 */
declare const sealed: unique symbol;

/**
 * An id that the caller never makes. It has no constructor. It is made by a type assertion at
 * the one place where the machine counts or the client reads a frame.
 */
export type Sealed<A, Key extends string> = A & { readonly [sealed]: Key };

/**
 * An id that the caller may supply. It has the structure of `Brand.Branded<A, Key>` in `effect`
 * 4.1.7, declared here because this package imports nothing from Effect. A type test asserts that
 * the two are the same type, so the client can treat it as an Effect brand.
 */
export type Branded<A, Key extends string> = A & {
    readonly "~effect/Brand": { readonly [K in Key]: Key };
};

/**
 * A value that is neither branded nor sealed. The constructor of a brand takes this, so a brand
 * is not made out of another brand or out of a sealed id.
 */
export type Unbranded<A> = A & {
    readonly "~effect/Brand"?: never;
    readonly [sealed]?: never;
};

/**
 * The id of a call. Only the machine makes one, so no two calls of a machine share an id. It is
 * the number the frame carries, so at run time it cannot hold its machine: its type does.
 */
export type CallId<Owner = unknown> = Sealed<number, "surrealdb/CallId"> & Owned<Owner>;
/** The number of a socket. Only the machine makes one, and each socket gets the next. */
export type Generation<Owner = unknown> = Sealed<number, "surrealdb/Generation"> & Owned<Owner>;
/** The id of a session. Only the client makes one. */
export type SessionId = Sealed<string, "surrealdb/SessionId">;
/** The server's id for an interactive transaction. Only the client makes one, from a reply. */
export type TransactionId = Sealed<string, "surrealdb/TransactionId">;
/**
 * The server's id for a live query. A caller may supply one, to attach to a query it started
 * itself, so this id is not sealed.
 */
export type LiveQueryId = Branded<string, "surrealdb/LiveQueryId">;

// ---------------------------------------------------------------------------------------------
// Phases
// ---------------------------------------------------------------------------------------------

/** The phases of a connection. */
export type Phase = "connecting" | "handshaking" | "ready" | "closed";
/** The phases that have a socket. */
export type OpenPhase = "handshaking" | "ready";
/**
 * Who made a call, and so where it may be sent.
 *
 * - `user`: the client's calls. They wait until the machine is ready, and for whichever socket
 *   is ready then.
 * - `internal`: the handshake's own calls (version, attach, use, set, authenticate). Each belongs
 *   to the handshake of one socket and is sent only during it.
 * - `socket`: a call bound to one open socket, in either open phase: a ping, or the
 *   `query_cancel` of a stream that exists only on that socket. It is never sent on another, and
 *   when its socket ends before its turn it is unavailable, not moved.
 */
export type Origin = "user" | "internal" | "socket";

/** The steps of the handshake, in order. Each call of the handshake belongs to one. */
export const handshakeSteps = ["version", "authenticate", "restore"] as const;
export type HandshakeStep = (typeof handshakeSteps)[number];

/** Why a machine closed. */
export type ClosedReason = "closed" | "reconnect-exhausted";

/**
 * Why a socket is to be closed: the client is closing, a `send` on it threw, a ping had no answer
 * in time, or the server failed a ping.
 */
export type CloseReason = "shutdown" | "send-failed" | "pong-timeout" | "ping-failed";

/**
 * What the machine shows of itself. Each variant holds only what its phase has: there is no
 * generation without a socket, and only a closed machine has a reason for being closed.
 */
export type MachineState<Owner = unknown> =
    | { readonly phase: "connecting" }
    | { readonly phase: "handshaking"; readonly generation: Generation<Owner> }
    | { readonly phase: "ready"; readonly generation: Generation<Owner> }
    | { readonly phase: "closed"; readonly reason: ClosedReason };

/**
 * The origins a gate lets through. Every origin when the phase is known to be `ready`, and only
 * the calls of the socket itself otherwise: its handshake's and those bound to it. A gate whose
 * phase is not known counts as `handshaking`.
 */
export type WritableIn<P extends OpenPhase> = [P] extends ["ready"]
    ? Origin
    : "internal" | "socket";

// ---------------------------------------------------------------------------------------------
// Requests, replies and outcomes
// ---------------------------------------------------------------------------------------------

/** One RPC request. The driver adds the call's id when it frames it. */
export interface Request {
    readonly method: string;
    readonly params?: ReadonlyArray<unknown>;
    readonly session?: SessionId;
    readonly txn?: TransactionId;
}

/**
 * The server's answer to one call, already read from its frame. `E` is what an error is read as.
 * A machine made by `withConnection` reads frames itself, and its `E` is `CallError` of
 * `frames.ts`: the server's error by kind, or a frame that was not one. A machine made by
 * `withMachine` is given replies a driver read, and does not know what an error holds.
 */
export type Reply<E = unknown> =
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly error: E };

/** Why a written call ended without an answer. */
export type TerminationReason = "disconnected" | "closed";
/**
 * Why a call ended before it was written: the machine closed, or, for a call of the handshake or
 * one bound to a socket, its socket ended before the call's turn to be sent.
 */
export type UnavailableReason = ClosedReason | "disconnected";

/**
 * Why a call of this origin can end before it was written. A user call is never unavailable for
 * `disconnected`: it waits for the next socket. Read for each origin of a union, so a union that
 * may hold a call of the handshake has every reason.
 */
export type UnavailableIn<From extends Origin> = From extends "user"
    ? ClosedReason
    : UnavailableReason;

/** A call that ended before it was written, for `reason`. */
export interface Unavailable<Reason extends UnavailableReason = UnavailableReason> {
    readonly kind: "unavailable";
    readonly sent: false;
    readonly reason: Reason;
}

/**
 * How a call ended. `sent` follows from the kind: `unavailable` is the only outcome of a call that
 * was never written, and it cannot be given to a call that was. `E` is what a server error is
 * read as (`Reply`).
 */
export type Outcome<E = unknown> =
    | { readonly kind: "result"; readonly sent: true; readonly value: unknown }
    | { readonly kind: "server-error"; readonly sent: true; readonly error: E }
    | { readonly kind: "terminated"; readonly sent: true; readonly reason: TerminationReason }
    | Unavailable;

/** Whether a call in this state reached the socket. */
export type Sent<State extends "waiting" | "written"> = {
    readonly waiting: false;
    readonly written: true;
}[State];

/**
 * The outcomes a call in this state, of this origin, can have. A call whose state is not known can
 * have none, so it cannot be settled until its state is. A user call that was never written has
 * one reason fewer than the others (`UnavailableIn`).
 */
export type OutcomeFor<
    State extends "waiting" | "written",
    From extends Origin = Origin,
    E = unknown,
> = [State] extends ["waiting"]
    ? Unavailable<UnavailableIn<From>>
    : [State] extends ["written"]
      ? Exclude<Outcome<E>, Unavailable>
      : never;

// ---------------------------------------------------------------------------------------------
// Inputs, by the phase that accepts them
// ---------------------------------------------------------------------------------------------

/** A socket opened. The machine gives it the next generation. */
export interface SocketOpened {
    readonly kind: "socket-opened";
}

/**
 * The driver handed the frame of this ticket to `socket.send` once. `threw` says whether `send`
 * threw. Only this input makes a call written, and it makes one. A `send` that threw ends the
 * socket in the same step: the attempted call is terminated as sent, since its outcome is not
 * known, and the calls that never had their attempt wait for the next socket.
 *
 * It is ignored, with `ticket`, unless the ticket is the one the machine offered last, of this
 * machine and of the open socket, not used before.
 */
export interface SendAttempted<Owner = unknown> {
    readonly kind: "send-attempted";
    readonly ticket: Ticket<Owner>;
    readonly threw: boolean;
    /**
     * The call was written in a form that is never sent twice, such as a streamed query, whose
     * reader may hold part of its answer: it is terminated when its socket ends, whatever the
     * machine's `resend` says.
     */
    readonly once?: boolean;
}

/**
 * The handshake on this socket finished, on evidence: the version check, authentication or the
 * driver's statement that the session is unauthenticated, and every restore call registered on
 * this socket. Waiting user calls are then offered, one at a time.
 *
 * It is ignored with `unanswered` while a call of the handshake has no answer, and with
 * `evidence` unless each piece is this machine's own, of this socket, of the step it is given
 * for, not used before, and the restore calls are all there. That the driver checked each answer
 * before it gave the evidence back is the driver's word.
 */
export interface HandshakeDone<Owner = unknown> {
    readonly kind: "handshake-done";
    readonly generation: Generation<Owner>;
    readonly version: Passed<Owner, "version">;
    readonly authentication: Passed<Owner, "authenticate"> | "unauthenticated";
    readonly restored: ReadonlyArray<Passed<Owner, "restore">>;
}

/** The server answered a call on this socket. */
export interface ReplyReceived<Owner = unknown, E = unknown> {
    readonly kind: "reply";
    readonly generation: Generation<Owner>;
    readonly id: CallId<Owner>;
    readonly reply: Reply<E>;
}

/**
 * This socket ended. Every call written to it is terminated; every user call that was not
 * attempted waits for the next socket; a call bound to it that was not attempted is unavailable.
 * A close that names an older socket is not accepted: it is ignored with `generation`.
 */
export interface SocketClosed<Owner = unknown> {
    readonly kind: "socket-closed";
    readonly generation: Generation<Owner>;
}

/** The client is closing, or reconnecting gave up. Every call is settled. */
export interface Shutdown {
    readonly kind: "shutdown";
    readonly reason: ClosedReason;
}

/** The inputs each phase accepts. An input that arrives in another phase is ignored. */
export interface InputByPhase<Owner = unknown, E = unknown> {
    readonly connecting: SocketOpened | Shutdown;
    readonly handshaking:
        | SendAttempted<Owner>
        | HandshakeDone<Owner>
        | ReplyReceived<Owner, E>
        | SocketClosed<Owner>
        | Shutdown;
    readonly ready: SendAttempted<Owner> | ReplyReceived<Owner, E> | SocketClosed<Owner> | Shutdown;
    readonly closed: never;
}
export type InputIn<P extends Phase, Owner = unknown, E = unknown> = InputByPhase<Owner, E>[P];
export type Input<Owner = unknown, E = unknown> = InputIn<Phase, Owner, E>;

// ---------------------------------------------------------------------------------------------
// Commands and answers
// ---------------------------------------------------------------------------------------------

/**
 * Close this socket now, without waiting for its close handshake (#750). The machine has already
 * ended it: what was written to it is terminated, and a later `socket-closed` for it is ignored.
 */
export interface CloseSocketCommand<Owner = unknown, Reason extends CloseReason = CloseReason> {
    readonly kind: "close-socket";
    readonly generation: Generation<Owner>;
    readonly reason: Reason;
}

/**
 * What the driver must do, in order, in the same turn. A `settle` can be built only by the
 * functions in `call.ts`, from a call in the right state. Writing is not a command: the driver
 * takes one ticket at a time with `next()`. This machine closes a socket only because the client
 * is closing or a `send` threw; the heartbeat's reasons are `withConnection`'s.
 */
export type Command<Owner = unknown, E = unknown> =
    | SettleCommand<Owner, E>
    | CloseSocketCommand<Owner, "shutdown" | "send-failed">;

/**
 * Why an input was ignored.
 *
 * - `phase`: the phase does not accept it.
 * - `generation`: it names a socket that is not the open one.
 * - `unanswered`: the handshake cannot finish while one of its own calls has no answer.
 * - `unknown-call`: a reply names a call the machine does not hold. It was withdrawn, it was
 *   answered already, it belongs to another socket's handshake, or it never existed.
 * - `ticket`: a send attempt names a ticket that is not the one the machine offered last.
 * - `evidence`: the handshake's evidence is not complete, not this machine's, or used already.
 */
export type Ignored =
    | "phase"
    | "generation"
    | "unanswered"
    | "unknown-call"
    | "ticket"
    | "evidence";

/** The answer to a step. An input that is ignored says why and changes nothing. */
export type Step<Owner = unknown, E = unknown> =
    | { readonly accepted: true; readonly commands: ReadonlyArray<Command<Owner, E>> }
    | { readonly accepted: false; readonly ignored: Ignored };

/**
 * The answer to `register`. A closed machine refuses, with the reason it closed for, and then no
 * id exists.
 *
 * An internal call belongs to the handshake of one socket, and is refused unless that socket is
 * open and its handshake is not done: `phase` when there is no socket or the handshake is over,
 * `generation` when the socket it names is not the open one. A call bound to a socket is refused
 * the same way unless that socket is open, in either phase. No id is made for either. A user call
 * is never refused that way, and its type says so.
 */
export type Registration<Owner = unknown, From extends Origin = Origin> =
    | { readonly accepted: true; readonly id: CallId<Owner> }
    | { readonly accepted: false; readonly outcome: Unavailable<ClosedReason> }
    | ([From] extends ["user"]
          ? never
          : { readonly accepted: false; readonly ignored: "phase" | "generation" });

/**
 * The answer to `cancel`. `written` is also the answer for a call held to be written again
 * (`MachineOptions`), with the generation of the socket that carried it last. `settled` means the
 * machine holds no such call: it was settled, it was cancelled before, or it never existed.
 */
export type Cancellation<Owner = unknown> =
    | { readonly was: "waiting"; readonly sent: false }
    | { readonly was: "written"; readonly sent: true; readonly generation: Generation<Owner> }
    | { readonly was: "settled" };

// ---------------------------------------------------------------------------------------------
// The machine
// ---------------------------------------------------------------------------------------------

/**
 * The life of every call of one connection: phases, gating, generations, the send boundary, the
 * handshake's evidence, cancel and shutdown. `E` is what a server error is read as (`Reply`).
 *
 * A driver that frames requests and reads frames itself drives this machine, made by
 * `withMachine`. `withConnection` makes the whole connection around one: it frames, reads, routes
 * streams and live notifications, and keeps the heartbeat, in the same step.
 *
 * The send boundary, when nothing was handed to `send`: a driver whose frame for a ticket could
 * not be made withdraws the call with `cancel`, which answers that it was not sent, and fails it
 * with its own encoding error. It does not report an attempt, since none was made. A connection
 * made by `withConnection` encodes the frame itself and does the same before it offers anything.
 */
export interface ConnectionMachine<Owner = unknown, E = unknown> {
    /** The phase, and the generation of the socket if there is one. */
    readonly state: MachineState<Owner>;
    /**
     * Registers a user call. It waits until the machine is ready and its turn comes to be sent.
     * The machine makes the id.
     */
    register(origin: "user", request: Request): Registration<Owner, "user">;
    /**
     * Registers a call of one step of the handshake of the socket of `generation`. It is queued
     * to be sent if that socket is open and its handshake is not done, and refused otherwise. An
     * internal call is never sent on another socket.
     */
    register(
        origin: "internal",
        request: Request,
        generation: Generation<Owner>,
        step: HandshakeStep,
    ): Registration<Owner, "internal">;
    /**
     * Registers a call bound to the open socket of `generation`, in either open phase: a ping, or
     * the `query_cancel` of a stream of that socket. It is sent before any call of the handshake
     * or of the user that is due, and refused when that socket is not the open one.
     */
    register(
        origin: "socket",
        request: Request,
        generation: Generation<Owner>,
    ): Registration<Owner, "socket">;
    /** Withdraws a call, and says at once whether it had been written. */
    cancel(id: CallId<Owner>): Cancellation<Owner>;
    /**
     * The ticket of the next call to send on the open socket, or nothing when none is due. The
     * same ticket until a `send-attempted` input uses it, or the call is withdrawn.
     */
    next(): Ticket<Owner> | undefined;
    /** Takes one input and returns the commands it causes. */
    step(input: Input<Owner, E>): Step<Owner, E>;
}

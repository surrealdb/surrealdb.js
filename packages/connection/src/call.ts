/**
 * The record of a call, its states, the ticket of a send, the evidence of a handshake step, and
 * the only functions that make, move or end any of them.
 *
 * The types carry these rules, so no test has to observe them:
 *
 * - A call becomes written only through a send attempt. `offer` makes a ticket from a waiting
 *   call, and `attempt` makes a written call from a ticket and from nothing else. The machine
 *   calls `attempt` only for the ticket of a `send-attempted` input, one ticket at a time.
 * - Nothing written is written again on its own socket. A written call does not fit `offer`, and
 *   holds no request that can be read. Only a machine made to resend (`MachineOptions`) asks
 *   `attempt` to keep the request of a user call, and only `again` reads it, once that call's
 *   socket has ended: it makes a resent call, which waits for the next ready socket.
 * - A user call is not written before the connection is ready. `offer` needs a gate, and the gate
 *   of the handshake lets internal calls through and nothing else, resent calls included.
 * - An error never misreports delivery. A waiting call can only become `unavailable`, which says
 *   it was not sent. A written call, and a resent call, which was written once, can only become
 *   an outcome that says it was.
 * - A user call is never unavailable for `disconnected`: `unavailable` takes, for a user call,
 *   only the reasons a machine closes for, and a settle command says which origin its call had,
 *   so a check of `origin` narrows its outcome.
 *
 * Every type carries the owner of the machine that made it, invariantly, so a value of one
 * machine does not fit another. A ticket and a piece of evidence also hold their machine's owner
 * at run time, in a private field, so that the machine can compare it by reference.
 *
 * A record, a ticket, a settle command and a piece of evidence are instances of classes that this
 * file does not export as values. Each has a private field, so an object that merely has the same
 * properties is not one: a copy made with a spread, with one field changed, does not compile as
 * one. Each is frozen, and so is a settle command's outcome, so nothing can be changed in place.
 *
 * One hole is left that no type of ours can close: the library type of `Object.assign` says that
 * its result has the type of every argument, so `Object.assign({}, ticket)` is typed as a ticket
 * though it is not one. `isGenuine` reads the private field, and the machine refuses such a copy.
 *
 * TypeScript has no linear types: after `attempt(ticket)` the old ticket still exists. The machine
 * accepts only the ticket it offered last, once, and keeps each record in one map.
 */
import type {
    CallId,
    Cancellation,
    ClosedReason,
    Generation,
    HandshakeStep,
    OpenPhase,
    Origin,
    Outcome,
    OutcomeFor,
    Reply,
    Request,
    TerminationReason,
    Unavailable,
    UnavailableReason,
    WritableIn,
} from "./index.ts";

/** The states of a call that the machine still holds. */
export type CallState = "waiting" | "written";

/**
 * The run-time identity of one machine. Each machine makes one, and a ticket or a piece of
 * evidence holds it, so the machine can tell its own from another's when the types are erased.
 */
class OwnerRecord<in out Owner> {
    readonly #owner = true;
    /** Never read: it makes the type of the owner part of the type of the record. */
    declare readonly owner: (owner: Owner) => Owner;

    constructor() {
        Object.freeze(this);
    }

    /** True for every owner this file made. It reads a private field. */
    get genuine(): boolean {
        return this.#owner;
    }
}

/** A call that has not been written. It holds the request it will send. */
class WaitingRecord<Owner, From extends Origin = Origin> {
    readonly #state = "waiting";
    readonly id: CallId<Owner>;
    readonly origin: From;
    readonly request: Request;
    /** The step of the handshake a call of the handshake belongs to. A user call has none. */
    readonly step: HandshakeStep | undefined;

    constructor(
        id: CallId<Owner>,
        origin: From,
        request: Request,
        step: HandshakeStep | undefined,
    ) {
        this.id = id;
        this.origin = origin;
        this.request = request;
        this.step = step;
        Object.freeze(this);
    }

    /** The state of the call. It reads a private field, which only this class can give. */
    get state(): "waiting" {
        return this.#state;
    }
}

/**
 * The right to hand one call's frame to the socket once. The machine offers one at a time, and
 * takes it back with the `send-attempted` input that reports the attempt.
 */
class TicketRecord<Owner, From extends Origin = Origin> {
    readonly #owner: OwnerRecord<Owner>;
    readonly kind = "ticket";
    readonly id: CallId<Owner>;
    readonly origin: From;
    /** The socket this ticket may be sent on, and no other. */
    readonly generation: Generation<Owner>;
    /** What to send. The driver frames it with the id. */
    readonly request: Request;
    readonly step: HandshakeStep | undefined;

    constructor(
        owner: OwnerRecord<Owner>,
        call: WaitingRecord<Owner, From> | ResentRecord<Owner>,
        origin: From,
        generation: Generation<Owner>,
    ) {
        this.#owner = owner;
        this.id = call.id;
        this.origin = origin;
        this.generation = generation;
        this.request = call.request;
        this.step = call.step;
        Object.freeze(this);
    }

    /** True when this ticket was made by the machine of `owner`. It reads a private field. */
    isOf(owner: OwnerRecord<Owner>): boolean {
        return this.#owner === owner;
    }
}

/**
 * A call that was handed to the socket. It holds the generation of the socket that carried it. It
 * holds no request that can be read: there is nothing to send again on its socket. A user call of
 * a machine made to resend keeps its request in a private field, which only `again` reads.
 */
class WrittenRecord<Owner, From extends Origin = Origin> {
    readonly #state = "written";
    readonly #again: Request | undefined;
    readonly id: CallId<Owner>;
    readonly origin: From;
    readonly generation: Generation<Owner>;
    readonly step: HandshakeStep | undefined;

    constructor(
        call: WaitingRecord<Owner, From> | ResentRecord<Owner>,
        origin: From,
        ticket: TicketRecord<Owner>,
        again: Request | undefined,
    ) {
        this.id = call.id;
        this.origin = origin;
        this.generation = ticket.generation;
        this.step = call.step;
        this.#again = again;
        Object.freeze(this);
    }

    /** The state of the call. It reads a private field, which only this class can give. */
    get state(): "written" {
        return this.#state;
    }

    /** The request kept to be sent again, when the machine kept one. Read by `again` alone. */
    get kept(): Request | undefined {
        return this.#again;
    }
}

/**
 * A user call that was written to a socket that ended, held to be written again on the next
 * ready socket. It holds its request, and the generation of the socket that carried it last.
 * It was written once, so every outcome it can have says it was sent: no function makes it
 * `unavailable`.
 */
class ResentRecord<Owner> {
    readonly #state = "resent";
    readonly id: CallId<Owner>;
    readonly origin = "user";
    readonly request: Request;
    readonly step = undefined;
    /** The socket that carried it last. */
    readonly generation: Generation<Owner>;

    constructor(call: WrittenRecord<Owner, "user">, request: Request) {
        this.id = call.id;
        this.request = request;
        this.generation = call.generation;
        Object.freeze(this);
    }

    /** The state of the call. It reads a private field, which only this class can give. */
    get state(): "resent" {
        return this.#state;
    }
}

/**
 * The machine's word that a call of the handshake was answered with a result on this socket. The
 * driver checks the answer and gives the evidence back in `handshake-done`. A call answered with
 * a server error, or never answered, gives none.
 */
class PassedRecord<Owner, Step extends HandshakeStep = HandshakeStep> {
    readonly #owner: OwnerRecord<Owner>;
    readonly kind = "passed";
    readonly step: Step;
    readonly id: CallId<Owner>;
    readonly generation: Generation<Owner>;

    constructor(owner: OwnerRecord<Owner>, call: WrittenRecord<Owner>, step: Step) {
        this.#owner = owner;
        this.step = step;
        this.id = call.id;
        this.generation = call.generation;
        Object.freeze(this);
    }

    /** True when this evidence was made by the machine of `owner`. It reads a private field. */
    isOf(owner: OwnerRecord<Owner>): boolean {
        return this.#owner === owner;
    }
}

/**
 * The right to offer a call to one socket in one open phase. Only this file makes one: the gate of
 * the handshake when a socket opens, and the gate of the ready phase from the gate of the
 * handshake and the evidence of its version check, on the same socket. An object that merely has
 * a phase and a generation is not a gate (F33).
 */
class GateRecord<Owner, P extends OpenPhase = OpenPhase> {
    readonly #owner: OwnerRecord<Owner>;
    readonly kind = "gate";
    readonly phase: P;
    readonly generation: Generation<Owner>;

    constructor(owner: OwnerRecord<Owner>, phase: P, generation: Generation<Owner>) {
        this.#owner = owner;
        this.phase = phase;
        this.generation = generation;
        Object.freeze(this);
    }

    /** True when this gate was made by the machine of `owner`. It reads a private field. */
    isOf(owner: OwnerRecord<Owner>): boolean {
        return this.#owner === owner;
    }
}

/** Give this call its outcome. */
class SettleRecord<Owner, Ended extends Outcome<unknown> = Outcome, From extends Origin = Origin> {
    readonly #made = true;
    readonly kind = "settle";
    readonly id: CallId<Owner>;
    /** Who made the call. A check of it narrows the outcome (`SettleCommand`). */
    readonly origin: From;
    readonly outcome: Ended;
    /** For a call of the handshake answered with a result: the evidence of its step. */
    readonly passed: Passed<Owner> | undefined;

    constructor(id: CallId<Owner>, origin: From, outcome: Ended, passed?: Passed<Owner>) {
        this.id = id;
        this.origin = origin;
        // The outcome is frozen too, so a mutable view of it cannot change what delivery it reports.
        this.outcome = Object.freeze(outcome);
        this.passed = passed;
        Object.freeze(this);
    }

    /** True for every command this file made. It reads a private field. */
    get genuine(): boolean {
        return this.#made;
    }
}

// The classes are exported as types only. Nothing outside this file can construct one.
export type MachineOwner<Owner> = OwnerRecord<Owner>;
export type WaitingCall<Owner = unknown, From extends Origin = Origin> = WaitingRecord<Owner, From>;
export type WrittenCall<Owner = unknown, From extends Origin = Origin> = WrittenRecord<Owner, From>;
/** A user call written to a socket that ended, held to be written again (`MachineOptions`). */
export type ResentCall<Owner = unknown> = ResentRecord<Owner>;
/** A user call the machine holds until its turn: never written, or held to be written again. */
export type UserWaiting<Owner = unknown> = WaitingCall<Owner, "user"> | ResentCall<Owner>;
export type Ticket<Owner = unknown, From extends Origin = Origin> = TicketRecord<Owner, From>;
/**
 * The right to offer a call to a socket. Only the state of an open phase has a gate, so nothing is
 * offered without a socket, and every ticket names the generation of the socket it is for. The
 * gate of the ready phase is made only from the evidence of the handshake's version check.
 */
export type Gate<Owner = unknown, P extends OpenPhase = OpenPhase> = GateRecord<Owner, P>;
/**
 * A settle command, of a call in the state named, of the origin named. `E` is what a server error
 * is read as.
 */
export type Settle<
    Owner = unknown,
    State extends CallState = CallState,
    From extends Origin = Origin,
    E = unknown,
> = SettleRecord<Owner, OutcomeFor<State, From, E>, From>;
/**
 * Any settle command. It is a union in which a check of `origin` narrows the outcome: a user
 * call's outcome is never `unavailable` for `disconnected`.
 */
export type SettleCommand<Owner = unknown, E = unknown> =
    | Settle<Owner, "written", Origin, E>
    | Settle<Owner, "waiting", "user", E>
    | Settle<Owner, "waiting", "internal" | "socket", E>;
/**
 * The evidence of one step of the handshake. `Passed<Owner>` is a union with one member for each
 * step, so a check of `step` narrows it.
 */
export type Passed<Owner = unknown, Step extends HandshakeStep = HandshakeStep> = {
    readonly [S in Step]: PassedRecord<Owner, S>;
}[Step];

/** A call the machine holds, in the state named. */
export type Call<
    Owner = unknown,
    State extends CallState = CallState,
    From extends Origin = Origin,
> = {
    readonly waiting: WaitingCall<Owner, From>;
    readonly written: WrittenCall<Owner, From>;
}[State];

/** A waiting call of either origin, as a union that a check of `origin` narrows. */
export type Waiting<Owner = unknown> = {
    readonly [From in Origin]: WaitingCall<Owner, From>;
}[Origin];
/** A written call of either origin, as a union that a check of `origin` narrows. */
export type Written<Owner = unknown> = {
    readonly [From in Origin]: WrittenCall<Owner, From>;
}[Origin];

/** Makes the identity of a new machine. Used by the machine alone, once. */
export const makeOwner = <Owner>(): MachineOwner<Owner> => new OwnerRecord<Owner>();

/** Makes the record of a new call. Used by the machine alone, once for each id it makes. */
export const admit = <Owner, From extends Origin>(
    id: CallId<Owner>,
    origin: From,
    request: Request,
    step?: HandshakeStep,
): WaitingCall<Owner, From> => new WaitingRecord(id, origin, request, step);

/** The gate of the handshake of a socket that has just opened. Used by the machine alone. */
export const handshakeGate = <Owner>(
    owner: MachineOwner<Owner>,
    generation: Generation<Owner>,
): Gate<Owner, "handshaking"> => new GateRecord(owner, "handshaking", generation);

/**
 * The gate of the ready phase, from the gate of the handshake and the evidence that its version
 * check passed. The type asks for the evidence; the machine checks it is fresh, of this socket
 * and of this machine, before it calls this, and in one place only (`fresh` in `machine.ts`).
 * Used by the machine alone.
 */
export const readyGate = <Owner>(
    owner: MachineOwner<Owner>,
    gate: Gate<Owner, "handshaking">,
    _version: Passed<Owner, "version">,
): Gate<Owner, "ready"> => new GateRecord(owner, "ready", gate.generation);

/**
 * Offers a waiting call to be sent through a gate. This is the only source of a ticket. A user
 * call, and a resent call, which is a user call, need the gate of the ready phase.
 */
export const offer = <Owner, P extends OpenPhase, From extends WritableIn<P>>(
    owner: MachineOwner<Owner>,
    gate: Gate<Owner, P>,
    call: WaitingCall<Owner, From> | ("user" extends From ? ResentCall<Owner> : never),
): Ticket<Owner, From> =>
    // type assertion: a resent call is offered only where `From` admits "user", its origin
    new TicketRecord(owner, call, call.origin as From, gate.generation);

/**
 * A waiting call, or a resent one, whose ticket's frame was handed to the socket, now written to
 * the ticket's socket. This is the only way a call becomes written. It takes one ticket and the
 * one call it names: one attempt, one call. A ticket of another call gives nothing. With `keep`,
 * a user call keeps its request, so that `again` can hold it to be written on another socket.
 */
export function attempt<Owner, From extends Origin>(
    ticket: Ticket<Owner>,
    call: WaitingCall<Owner, From>,
    keep?: boolean,
): WrittenCall<Owner, From> | undefined;
export function attempt<Owner>(
    ticket: Ticket<Owner>,
    call: UserWaiting<Owner>,
    keep?: boolean,
): WrittenCall<Owner, "user"> | undefined;
export function attempt<Owner>(
    ticket: Ticket<Owner>,
    call: WaitingCall<Owner> | ResentCall<Owner>,
    keep = false,
): WrittenCall<Owner> | undefined {
    if (ticket.id !== call.id) return undefined;
    const kept = keep && call.origin === "user" ? call.request : undefined;
    return new WrittenRecord(call, call.origin, ticket, kept);
}

/**
 * A user call written to a socket that ended, held to be written again on the next ready socket,
 * or nothing when its request was not kept (`attempt`). Used by the machine alone, when that
 * socket ends.
 */
export const again = <Owner>(call: WrittenCall<Owner, "user">): ResentCall<Owner> | undefined => {
    const request = call.kept;
    return request === undefined ? undefined : new ResentRecord(call, request);
};

/** True when a ticket or a piece of evidence is genuine and of this machine. */
export const isOf = <Owner>(
    value: Ticket<Owner> | Passed<Owner>,
    owner: MachineOwner<Owner>,
): boolean => (value instanceof TicketRecord || value instanceof PassedRecord) && value.isOf(owner);

/**
 * Ends a call that was never written. The outcome says it was not sent. A user call takes only
 * the reasons a machine closes for: it is never unavailable for `disconnected`, since it waits
 * for the next socket instead.
 */
export function unavailable<Owner>(
    call: WaitingCall<Owner, "user">,
    reason: ClosedReason,
): Settle<Owner, "waiting", "user", never>;
export function unavailable<Owner, From extends "internal" | "socket">(
    call: WaitingCall<Owner, From>,
    reason: UnavailableReason,
): Settle<Owner, "waiting", From, never>;
export function unavailable<Owner>(
    call: WaitingCall<Owner>,
    reason: ClosedReason,
): Settle<Owner, "waiting", Origin, never>;
export function unavailable<Owner>(
    call: WaitingCall<Owner>,
    reason: UnavailableReason,
): SettleRecord<Owner, Unavailable, Origin> {
    return new SettleRecord(call.id, call.origin, { kind: "unavailable", sent: false, reason });
}

/** Ends a written call whose socket ended first. The outcome says it was sent. */
export const terminated = <Owner, From extends Origin>(
    call: WrittenCall<Owner, From>,
    reason: TerminationReason,
): Settle<Owner, "written", From, never> =>
    new SettleRecord(call.id, call.origin, { kind: "terminated", sent: true, reason });

/**
 * Ends a resent call before it was written again: the machine closed first. It was written once,
 * so the outcome says it was sent, and was terminated for `reason`.
 */
export const abandoned = <Owner>(
    call: ResentCall<Owner>,
    reason: TerminationReason,
): Settle<Owner, "written", "user", never> =>
    new SettleRecord(call.id, call.origin, { kind: "terminated", sent: true, reason });

/**
 * Ends a written call with the server's answer. A call of the handshake answered with a result
 * carries the evidence of its step; any other call, or an answer that is an error, carries none.
 */
export const answered = <Owner, From extends Origin, E>(
    owner: MachineOwner<Owner>,
    call: WrittenCall<Owner, From>,
    reply: Reply<E>,
): Settle<Owner, "written", From, E> => {
    if (!reply.ok) {
        return new SettleRecord(call.id, call.origin, {
            kind: "server-error",
            sent: true,
            error: reply.error,
        });
    }
    const outcome = { kind: "result", sent: true, value: reply.value } as const;
    // Only a call of the handshake has a step, so only one carries evidence.
    if (call.step === undefined) return new SettleRecord(call.id, call.origin, outcome);
    return new SettleRecord(call.id, call.origin, outcome, passFor(owner, call, call.step));
};

/** The evidence of a step, as the member of the union for that step. */
const passFor = <Owner>(
    owner: MachineOwner<Owner>,
    call: WrittenCall<Owner, Origin>,
    step: HandshakeStep,
): Passed<Owner> => {
    switch (step) {
        case "version":
            return new PassedRecord(owner, call, "version");
        case "authenticate":
            return new PassedRecord(owner, call, "authenticate");
        case "restore":
            return new PassedRecord(owner, call, "restore");
    }
};

/** The answer to cancelling a call that was never written. */
export const withdrawWaiting = <Owner>(
    _call: WaitingCall<Owner>,
): Extract<Cancellation<Owner>, { was: "waiting" }> =>
    Object.freeze({ was: "waiting", sent: false } as const);

/**
 * The answer to cancelling a call that was written, or a resent call, which was written once: the
 * generation of the socket that carried it last.
 */
export const withdrawWritten = <Owner>(
    call: WrittenCall<Owner> | ResentCall<Owner>,
): Extract<Cancellation<Owner>, { was: "written" }> =>
    Object.freeze({ was: "written", sent: true, generation: call.generation } as const);

/**
 * The machine: phases, gating, generations, the send boundary, the handshake's evidence, cancel
 * and shutdown.
 *
 * It holds one connection's state in a closure. There is no module-level state. Every call record
 * lives in exactly one map and is taken out of it to be moved or ended. A machine made with
 * `resend` holds a user call written to a ready socket that ended to be written again on the
 * next, before the calls that never had their attempt, when `resend` allows its request and it
 * was not written in a form that is never sent twice (`SendAttempted.once`). The machine offers one
 * ticket at a time, and a call becomes written only when the driver reports the attempt to send
 * that ticket. A call bound to a socket is offered before any other that is due, so a ping is not
 * held behind a queue of user calls.
 */
import {
    abandoned,
    admit,
    again,
    answered,
    attempt,
    type Gate,
    handshakeGate,
    isOf,
    makeOwner,
    offer,
    type Passed,
    readyGate,
    type Ticket,
    terminated,
    type UserWaiting,
    unavailable,
    type WaitingCall,
    type WrittenCall,
    withdrawWaiting,
    withdrawWritten,
} from "./call.ts";
import type {
    CallId,
    Cancellation,
    ClosedReason,
    CloseReason,
    CloseSocketCommand,
    Command,
    ConnectionMachine,
    Generation,
    HandshakeDone,
    HandshakeStep,
    Ignored,
    Input,
    InputIn,
    MachineOptions,
    MachineState,
    Registration,
    Reply,
    Request,
    SendAttempted,
    Step,
    TerminationReason,
} from "./index.ts";

/**
 * The state of each phase. A variant holds only what its phase has. Written calls exist only with
 * a socket, so a socket cannot end without its written calls being settled: the next state has
 * nowhere to keep them. During the handshake only its own calls and those bound to its socket are
 * sent, and user calls wait; once ready only user calls and bound ones are, so the ready phase
 * cannot hold a call of the handshake: the maps have no room for one. A bound call is held only
 * beside its socket, so it cannot outlive it. Nothing at all is held once closed.
 */
type State<Owner> =
    | {
          readonly phase: "connecting";
          readonly waiting: Map<CallId<Owner>, UserWaiting<Owner>>;
      }
    | {
          readonly phase: "handshaking";
          readonly generation: Generation<Owner>;
          /** The right to offer this socket the calls of its handshake and those bound to it. */
          readonly gate: Gate<Owner, "handshaking">;
          readonly waiting: Map<CallId<Owner>, UserWaiting<Owner>>;
          /** Calls of the handshake, in order, that have not had their attempt. */
          readonly due: Map<CallId<Owner>, WaitingCall<Owner, "internal">>;
          /** Calls bound to this socket, in order, that have not had their attempt. */
          readonly bound: Map<CallId<Owner>, WaitingCall<Owner, "socket">>;
          readonly written: Map<CallId<Owner>, WrittenCall<Owner, "internal">>;
          readonly boundWritten: Map<CallId<Owner>, WrittenCall<Owner, "socket">>;
          /** Every restore call registered on this socket: the handshake needs evidence of each. */
          readonly restores: Set<CallId<Owner>>;
          /** Evidence made on this socket and not yet used. */
          readonly evidence: Set<Passed<Owner>>;
      }
    | {
          readonly phase: "ready";
          readonly generation: Generation<Owner>;
          /** Made only from the evidence of the handshake's version check on this socket. */
          readonly gate: Gate<Owner, "ready">;
          /** User calls, in order, that have not had their attempt on this socket. */
          readonly due: Map<CallId<Owner>, UserWaiting<Owner>>;
          readonly bound: Map<CallId<Owner>, WaitingCall<Owner, "socket">>;
          readonly written: Map<CallId<Owner>, WrittenCall<Owner, "user">>;
          readonly boundWritten: Map<CallId<Owner>, WrittenCall<Owner, "socket">>;
      }
    | { readonly phase: "closed"; readonly reason: ClosedReason };

type In<Owner, P extends State<Owner>["phase"]> = Extract<State<Owner>, { readonly phase: P }>;

/**
 * Makes a machine in the `connecting` phase. Only `withMachine` and `withConnection` call it. `E`
 * is what a server error in a reply is read as.
 */
export const make = <Owner, E = unknown>(
    options: MachineOptions = {},
): ConnectionMachine<Owner, E> => {
    const resend = options.resend;
    const owner = makeOwner<Owner>();
    let state: State<Owner> = { phase: "connecting", waiting: new Map() };
    /** The ticket offered last, until it is used, its call is withdrawn or the state moves on. */
    let offered: Ticket<Owner> | undefined;
    let calls = 0;
    let sockets = 0;

    // Every answer the machine gives is frozen, so a caller that changes one cannot change a
    // later one, nor what it reports.
    const ignored = (why: Ignored): Step<Owner, E> =>
        Object.freeze({ accepted: false, ignored: why });
    const accepted = (commands: ReadonlyArray<Command<Owner, E>>): Step<Owner, E> =>
        Object.freeze({ accepted: true, commands: Object.freeze(commands) });
    const refused = (reason: ClosedReason) =>
        Object.freeze({
            accepted: false,
            outcome: Object.freeze({ kind: "unavailable", sent: false, reason } as const),
        } as const);
    const closeSocket = <Reason extends CloseReason>(
        generation: Generation<Owner>,
        reason: Reason,
    ): CloseSocketCommand<Owner, Reason> =>
        Object.freeze({ kind: "close-socket", generation, reason });
    const notOpen = (why: "phase" | "generation") =>
        Object.freeze({ accepted: false, ignored: why } as const);
    const admitted = <From extends "user" | "internal" | "socket">(
        id: CallId<Owner>,
    ): Registration<Owner, From> => Object.freeze({ accepted: true, id });
    /** Moves to a new state. A ticket offered before belongs to the old one. */
    const enter = (next: State<Owner>): void => {
        state = next;
        offered = undefined;
    };

    // The two places an id is made. Each counter only rises, so no id and no generation is
    // made twice.
    const nextCallId = (): CallId<Owner> => {
        calls += 1;
        // A type assertion: a sealed id is a type only, and this counter is where it is made.
        return calls as CallId<Owner>;
    };
    const nextGeneration = (): Generation<Owner> => {
        sockets += 1;
        // A type assertion, for the same reason: the counter of sockets makes the generation.
        return sockets as Generation<Owner>;
    };

    // The helpers below append one command at a time. Spreading a long array into `push` passes
    // every element as an argument, and with enough calls that overflows the stack after the map
    // was emptied, so the calls would never be settled.

    /** Ends every written call of a socket, onto `commands`. The map is left empty. */
    const terminateAll = (
        commands: Array<Command<Owner, E>>,
        written: Map<CallId<Owner>, WrittenCall<Owner>>,
        reason: TerminationReason,
    ): Array<Command<Owner, E>> => {
        for (const call of written.values()) commands.push(terminated(call, reason));
        written.clear();
        return commands;
    };

    /**
     * Ends every waiting user call, onto `commands`. Only the reasons a machine closes for are
     * given: a user call that lost its socket waits for the next one instead. A resent call was
     * written once, so it is terminated as sent: by the client closing, or by the socket that
     * carried it when no other came. The map is left empty.
     */
    const refuseUsers = (
        commands: Array<Command<Owner, E>>,
        waiting: Map<CallId<Owner>, UserWaiting<Owner>>,
        reason: ClosedReason,
    ): Array<Command<Owner, E>> => {
        const ended = reason === "closed" ? "closed" : "disconnected";
        for (const call of waiting.values())
            commands.push(
                call.state === "resent" ? abandoned(call, ended) : unavailable(call, reason),
            );
        waiting.clear();
        return commands;
    };

    /** Ends every waiting call of one socket, onto `commands`. The map is left empty. */
    const refuseOfSocket = (
        commands: Array<Command<Owner, E>>,
        waiting: Map<CallId<Owner>, WaitingCall<Owner, "internal" | "socket">>,
        reason: ClosedReason | "disconnected",
    ): Array<Command<Owner, E>> => {
        for (const call of waiting.values()) commands.push(unavailable(call, reason));
        waiting.clear();
        return commands;
    };

    /**
     * Settles the call a reply answers. A reply to a call the machine does not hold is ignored:
     * the call was withdrawn or answered already, or it was never written to this socket.
     */
    const reply = (
        written: ReadonlyArray<Map<CallId<Owner>, WrittenCall<Owner>>>,
        id: CallId<Owner>,
        answer: Reply<E>,
        evidence?: Set<Passed<Owner>>,
    ): Step<Owner, E> => {
        for (const map of written) {
            const call = map.get(id);
            if (call === undefined) continue;
            map.delete(id);
            const settle = answered(owner, call, answer);
            if (settle.passed !== undefined) evidence?.add(settle.passed);
            return accepted([settle]);
        }
        return ignored("unknown-call");
    };

    /** The ticket names the call at the head of `due`, on this socket, and is the one offered. */
    const isOffered = (input: SendAttempted<Owner>, generation: Generation<Owner>): boolean =>
        offered !== undefined &&
        input.ticket === offered &&
        isOf(input.ticket, owner) &&
        input.ticket.generation === generation;

    const whileConnecting = (
        now: In<Owner, "connecting">,
        input: Input<Owner, E>,
    ): Step<Owner, E> => {
        switch (input.kind) {
            case "socket-opened": {
                // Nothing is due yet: the user calls wait for the handshake, and the handshake
                // has made no call of its own.
                const generation = nextGeneration();
                enter({
                    phase: "handshaking",
                    generation,
                    gate: handshakeGate(owner, generation),
                    waiting: new Map(now.waiting),
                    due: new Map(),
                    bound: new Map(),
                    written: new Map(),
                    boundWritten: new Map(),
                    restores: new Set(),
                    evidence: new Set(),
                });
                now.waiting.clear();
                return accepted([]);
            }
            case "shutdown": {
                const commands = refuseUsers([], now.waiting, input.reason);
                enter({ phase: "closed", reason: input.reason });
                return accepted(commands);
            }
            default:
                input satisfies Exclude<Input<Owner, E>, InputIn<"connecting", Owner, E>>;
                return ignored("phase");
        }
    };

    /** True when the evidence is this machine's, of this socket, unused and of its step. */
    const fresh = (
        now: In<Owner, "handshaking">,
        passed: Passed<Owner>,
        step: HandshakeStep,
    ): boolean =>
        isOf(passed, owner) &&
        passed.step === step &&
        passed.generation === now.generation &&
        now.evidence.has(passed);

    const handshakeDone = (
        now: In<Owner, "handshaking">,
        input: HandshakeDone<Owner>,
    ): Step<Owner, E> => {
        if (input.generation !== now.generation) return ignored("generation");
        // A call of the handshake still has no answer, or has not been sent. A call bound to the
        // socket, such as a ping, is not part of the handshake and does not hold it up.
        if (now.written.size > 0 || now.due.size > 0) return ignored("unanswered");
        const given: Array<readonly [Passed<Owner>, HandshakeStep]> = [[input.version, "version"]];
        if (input.authentication !== "unauthenticated") {
            given.push([input.authentication, "authenticate"]);
        }
        for (const passed of input.restored) given.push([passed, "restore"]);
        const used = new Set<Passed<Owner>>();
        for (const [passed, step] of given) {
            if (!fresh(now, passed, step) || used.has(passed)) return ignored("evidence");
            used.add(passed);
        }
        const restored = new Set(input.restored.map((passed) => passed.id));
        for (const id of now.restores) if (!restored.has(id)) return ignored("evidence");
        enter({
            phase: "ready",
            generation: now.generation,
            gate: readyGate(owner, now.gate, input.version),
            due: new Map(now.waiting),
            bound: new Map(now.bound),
            written: new Map(),
            boundWritten: new Map(now.boundWritten),
        });
        now.waiting.clear();
        now.bound.clear();
        now.boundWritten.clear();
        return accepted([]);
    };

    /**
     * The attempt of the ticket offered last: its call, taken out of `due`, written into
     * `written`. A ticket that is not the one offered, of this socket, names no call.
     */
    const attempted = <From extends "internal" | "socket">(
        input: SendAttempted<Owner>,
        generation: Generation<Owner>,
        due: Map<CallId<Owner>, WaitingCall<Owner, From>>,
        written: Map<CallId<Owner>, WrittenCall<Owner, From>>,
    ): boolean => {
        const call = due.get(input.ticket.id);
        if (call === undefined || !isOffered(input, generation)) return false;
        const done = attempt(input.ticket, call);
        if (done === undefined) return false;
        due.delete(done.id);
        offered = undefined;
        written.set(done.id, done);
        return true;
    };

    /**
     * The attempt of the ticket offered last, of a user call: as `attempted`, and the call keeps
     * its request when the machine resends and `resend` allows it, unless it was written in a
     * form that is never sent twice.
     */
    const attemptedUser = (
        input: SendAttempted<Owner>,
        generation: Generation<Owner>,
        due: Map<CallId<Owner>, UserWaiting<Owner>>,
        written: Map<CallId<Owner>, WrittenCall<Owner, "user">>,
    ): boolean => {
        const call = due.get(input.ticket.id);
        if (call === undefined || !isOffered(input, generation)) return false;
        const keep = resend !== undefined && input.once !== true && resend(call.request);
        const done = attempt(input.ticket, call, keep);
        if (done === undefined) return false;
        due.delete(done.id);
        offered = undefined;
        written.set(done.id, done);
        return true;
    };

    const whileHandshaking = (
        now: In<Owner, "handshaking">,
        input: Input<Owner, E>,
    ): Step<Owner, E> => {
        switch (input.kind) {
            case "send-attempted": {
                const done =
                    attempted(input, now.generation, now.bound, now.boundWritten) ||
                    attempted(input, now.generation, now.due, now.written);
                if (!done) return ignored("ticket");
                if (!input.threw) return accepted([]);
                return closeHandshake(now, "send-failed");
            }
            case "handshake-done":
                return handshakeDone(now, input);
            case "reply": {
                if (input.generation !== now.generation) return ignored("generation");
                const step = reply(
                    [now.written, now.boundWritten],
                    input.id,
                    input.reply,
                    now.evidence,
                );
                // A restore call the server answered with an error was carried out on this
                // socket and refused: its outcome is known, so it no longer holds the handshake
                // up (N02). The driver drops it from what it restores and reports it.
                if (step.accepted && !input.reply.ok) now.restores.delete(input.id);
                return step;
            }
            case "socket-closed":
                if (input.generation !== now.generation) return ignored("generation");
                return closeHandshake(now, undefined);
            case "shutdown": {
                const commands = terminateAll([], now.written, "closed");
                terminateAll(commands, now.boundWritten, "closed");
                refuseOfSocket(commands, now.due, input.reason);
                refuseOfSocket(commands, now.bound, input.reason);
                refuseUsers(commands, now.waiting, input.reason);
                commands.push(closeSocket(now.generation, "shutdown"));
                enter({ phase: "closed", reason: input.reason });
                return accepted(commands);
            }
            default:
                input satisfies Exclude<Input<Owner, E>, InputIn<"handshaking", Owner, E>>;
                return ignored("phase");
        }
    };

    /**
     * The socket of the handshake ended. Its written calls are terminated; its calls that never
     * had their attempt cannot be sent on another socket, so they are unavailable; the user calls
     * wait for the next socket.
     */
    const closeHandshake = (
        now: In<Owner, "handshaking">,
        failed: "send-failed" | undefined,
    ): Step<Owner, E> => {
        const commands = terminateAll([], now.written, "disconnected");
        terminateAll(commands, now.boundWritten, "disconnected");
        refuseOfSocket(commands, now.due, "disconnected");
        refuseOfSocket(commands, now.bound, "disconnected");
        if (failed !== undefined) {
            commands.push(closeSocket(now.generation, failed));
        }
        enter({ phase: "connecting", waiting: new Map(now.waiting) });
        now.waiting.clear();
        return accepted(commands);
    };

    /**
     * The socket of the ready phase ended. User calls that never had their attempt wait again;
     * calls bound to the socket cannot be sent on another, so they are unavailable. A written user
     * call is terminated, unless it kept its request (`attemptedUser`): then it waits to be
     * written again, in the order it was written, ahead of the calls that never had their attempt.
     */
    const closeReady = (
        now: In<Owner, "ready">,
        failed: "send-failed" | undefined,
    ): Step<Owner, E> => {
        const commands: Array<Command<Owner, E>> = [];
        const waiting = new Map<CallId<Owner>, UserWaiting<Owner>>();
        for (const call of now.written.values()) {
            const held = again(call);
            if (held === undefined) commands.push(terminated(call, "disconnected"));
            else waiting.set(held.id, held);
        }
        now.written.clear();
        for (const [id, call] of now.due) waiting.set(id, call);
        now.due.clear();
        terminateAll(commands, now.boundWritten, "disconnected");
        refuseOfSocket(commands, now.bound, "disconnected");
        if (failed !== undefined) {
            commands.push(closeSocket(now.generation, failed));
        }
        enter({ phase: "connecting", waiting });
        return accepted(commands);
    };

    const whileReady = (now: In<Owner, "ready">, input: Input<Owner, E>): Step<Owner, E> => {
        switch (input.kind) {
            case "send-attempted": {
                const done =
                    attempted(input, now.generation, now.bound, now.boundWritten) ||
                    attemptedUser(input, now.generation, now.due, now.written);
                if (!done) return ignored("ticket");
                if (!input.threw) return accepted([]);
                return closeReady(now, "send-failed");
            }
            case "reply":
                if (input.generation !== now.generation) return ignored("generation");
                return reply([now.written, now.boundWritten], input.id, input.reply);
            case "socket-closed":
                if (input.generation !== now.generation) return ignored("generation");
                return closeReady(now, undefined);
            case "shutdown": {
                const commands = terminateAll([], now.written, "closed");
                terminateAll(commands, now.boundWritten, "closed");
                refuseOfSocket(commands, now.bound, input.reason);
                refuseUsers(commands, now.due, input.reason);
                commands.push(closeSocket(now.generation, "shutdown"));
                enter({ phase: "closed", reason: input.reason });
                return accepted(commands);
            }
            default:
                input satisfies Exclude<Input<Owner, E>, InputIn<"ready", Owner, E>>;
                return ignored("phase");
        }
    };

    const step = (input: Input<Owner, E>): Step<Owner, E> => {
        switch (state.phase) {
            case "connecting":
                return whileConnecting(state, input);
            case "handshaking":
                return whileHandshaking(state, input);
            case "ready":
                return whileReady(state, input);
            case "closed":
                return ignored("phase");
        }
    };

    /** The ticket of the call at the head of the open socket's queue, the same until used. */
    const next = (): Ticket<Owner> | undefined => {
        if (offered !== undefined) return offered;
        switch (state.phase) {
            case "handshaking": {
                const bound = state.bound.values().next();
                if (bound.done !== true) {
                    offered = offer(owner, state.gate, bound.value);
                    return offered;
                }
                const head = state.due.values().next();
                if (head.done === true) return undefined;
                offered = offer(owner, state.gate, head.value);
                return offered;
            }
            case "ready": {
                const bound = state.bound.values().next();
                if (bound.done !== true) {
                    offered = offer(owner, state.gate, bound.value);
                    return offered;
                }
                const head = state.due.values().next();
                if (head.done === true) return undefined;
                offered = offer(owner, state.gate, head.value);
                return offered;
            }
            case "connecting":
            case "closed":
                return undefined;
        }
    };

    /** A user call waits until the machine is ready and its turn comes. */
    const registerUser = (request: Request): Registration<Owner, "user"> => {
        switch (state.phase) {
            case "connecting":
            case "handshaking": {
                const call = admit(nextCallId(), "user", request);
                state.waiting.set(call.id, call);
                return admitted(call.id);
            }
            case "ready": {
                const call = admit(nextCallId(), "user", request);
                state.due.set(call.id, call);
                return admitted(call.id);
            }
            case "closed":
                return refused(state.reason);
        }
    };

    /**
     * An internal call is queued to its socket while that socket's handshake is running.
     * Otherwise it is refused and no id is made: it is never sent on a socket whose handshake did
     * not make it.
     */
    const registerInternal = (
        request: Request,
        generation: Generation<Owner>,
        handshakeStep: HandshakeStep,
    ): Registration<Owner, "internal"> => {
        switch (state.phase) {
            case "connecting":
                return notOpen("phase");
            case "handshaking": {
                if (generation !== state.generation) return notOpen("generation");
                const call = admit(nextCallId(), "internal", request, handshakeStep);
                state.due.set(call.id, call);
                if (handshakeStep === "restore") state.restores.add(call.id);
                return admitted(call.id);
            }
            case "ready":
                return notOpen(generation === state.generation ? "phase" : "generation");
            case "closed":
                return refused(state.reason);
        }
    };

    /**
     * A call bound to a socket is queued to it while it is open, in either phase, and refused
     * otherwise, with no id made: it is never sent on another socket.
     */
    const registerBound = (
        request: Request,
        generation: Generation<Owner>,
    ): Registration<Owner, "socket"> => {
        switch (state.phase) {
            case "connecting":
                return notOpen("phase");
            case "handshaking":
            case "ready": {
                if (generation !== state.generation) return notOpen("generation");
                const call = admit(nextCallId(), "socket", request);
                state.bound.set(call.id, call);
                return admitted(call.id);
            }
            case "closed":
                return refused(state.reason);
        }
    };

    function register(origin: "user", request: Request): Registration<Owner, "user">;
    function register(
        origin: "internal",
        request: Request,
        generation: Generation<Owner>,
        handshakeStep: HandshakeStep,
    ): Registration<Owner, "internal">;
    function register(
        origin: "socket",
        request: Request,
        generation: Generation<Owner>,
    ): Registration<Owner, "socket">;
    function register(
        ...call:
            | readonly ["user", Request]
            | readonly ["internal", Request, Generation<Owner>, HandshakeStep]
            | readonly ["socket", Request, Generation<Owner>]
    ): Registration<Owner> {
        switch (call[0]) {
            case "user":
                return registerUser(call[1]);
            case "internal":
                return registerInternal(call[1], call[2], call[3]);
            case "socket":
                return registerBound(call[1], call[2]);
        }
    }

    const cancelWaiting = (
        waiting: Map<CallId<Owner>, WaitingCall<Owner> | UserWaiting<Owner>>,
        id: CallId<Owner>,
    ) => {
        const call = waiting.get(id);
        if (call === undefined) return undefined;
        waiting.delete(id);
        // A ticket for a call that is withdrawn is good for nothing.
        if (offered?.id === id) offered = undefined;
        // A resent call was written once: withdrawing it says so.
        return call.state === "resent" ? withdrawWritten(call) : withdrawWaiting(call);
    };

    const cancelWritten = (written: Map<CallId<Owner>, WrittenCall<Owner>>, id: CallId<Owner>) => {
        const call = written.get(id);
        if (call === undefined) return undefined;
        written.delete(id);
        return withdrawWritten(call);
    };

    const settled: Cancellation<Owner> = Object.freeze({ was: "settled" });

    const cancel = (id: CallId<Owner>): Cancellation<Owner> => {
        switch (state.phase) {
            case "connecting":
                return cancelWaiting(state.waiting, id) ?? settled;
            case "handshaking":
                return (
                    cancelWaiting(state.waiting, id) ??
                    cancelWaiting(state.due, id) ??
                    cancelWaiting(state.bound, id) ??
                    cancelWritten(state.written, id) ??
                    cancelWritten(state.boundWritten, id) ??
                    settled
                );
            case "ready":
                return (
                    cancelWaiting(state.due, id) ??
                    cancelWaiting(state.bound, id) ??
                    cancelWritten(state.written, id) ??
                    cancelWritten(state.boundWritten, id) ??
                    settled
                );
            case "closed":
                return settled;
        }
    };

    const show = (): MachineState<Owner> => {
        switch (state.phase) {
            case "connecting":
                return Object.freeze({ phase: state.phase });
            case "closed":
                return Object.freeze({ phase: state.phase, reason: state.reason });
            case "handshaking":
            case "ready":
                return Object.freeze({ phase: state.phase, generation: state.generation });
        }
    };

    return {
        get state() {
            return show();
        },
        register,
        cancel,
        next,
        step,
    };
};

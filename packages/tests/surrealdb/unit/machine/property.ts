/**
 * The machine's property, as a function of how a machine is made, so that it runs against the
 * machine and against changed copies of it (`mutants.test.ts`), which it must refuse.
 *
 * Across random sequences of inputs, a send that throws included: no call is written twice, a call
 * is written only by the attempt of its own ticket, every call ends once, what a call is told
 * about delivery is what happened, the handshake finishes only on complete and fresh evidence, a
 * refusal or an ignored input changes nothing, and each answer of `cancel` is what happened. A
 * call bound to a socket is sent only on that socket, a user call is never told it was unavailable
 * because its socket ended, and a close that names an older socket is not accepted.
 *
 * With `resend`, the machine is made to write user calls again (`MachineOptions`), for requests
 * that allow it, and sends are sometimes marked `once`. Then a user call is written at most once
 * on each socket, again only when its last write kept its request and that socket ended before
 * its answer, and it is never told it was not sent once it was written.
 */
import { expect } from "bun:test";
import type {
    CallId,
    Command,
    ConnectionMachine,
    Generation,
    HandshakeStep,
    Input,
    MachineOptions,
    Outcome,
    Passed,
    Request,
    Ticket,
} from "@surrealdb/connection";
import fc from "fast-check";

/** How a machine is made: `withMachine`, or the same function of a changed copy. */
export type WithMachine = <A>(
    use: <Owner>(machine: ConnectionMachine<Owner>) => A,
    options?: MachineOptions,
) => A;

/** Whether the machine is made to resend, and which requests it resends. */
export type Resending = "never" | "resend";

/** The requests a resending machine writes again: those not named `once-`. */
const resendable = (request: Request): boolean => !request.method.startsWith("once-");

/** Whether an input names the socket that is open, or one of the sockets there has been. */
type Stale = { readonly use: false } | { readonly use: true; readonly pick: number };

/** How the driver finishes the handshake: honestly, or with a piece of evidence wrong. */
type Honesty = "honest" | "drop-restore" | "replay";

type Action =
    | { readonly do: "register"; readonly origin: "user"; readonly resendable: boolean }
    | {
          readonly do: "register";
          readonly origin: "internal";
          readonly step: HandshakeStep;
          readonly stale: Stale;
      }
    | { readonly do: "register"; readonly origin: "socket"; readonly stale: Stale }
    | { readonly do: "cancel"; readonly pick: number }
    | { readonly do: "reply"; readonly pick: number; readonly ok: boolean; readonly stale: Stale }
    | { readonly do: "open" }
    /** Open a socket and run the whole handshake honestly: a macro, so that runs reach ready. */
    | { readonly do: "connect"; readonly restores: number; readonly drop: boolean }
    /** Take the ticket that is due without attempting it. */
    | { readonly do: "peek" }
    | {
          readonly do: "send";
          readonly threw: boolean;
          readonly replay: boolean;
          readonly once: boolean;
      }
    | { readonly do: "handshake-done"; readonly stale: Stale; readonly honesty: Honesty }
    | { readonly do: "close"; readonly stale: Stale }
    | { readonly do: "shutdown"; readonly reason: "closed" | "reconnect-exhausted" };

const stale: fc.Arbitrary<Stale> = fc.oneof(
    { weight: 3, arbitrary: fc.constant({ use: false as const }) },
    { weight: 1, arbitrary: fc.record({ use: fc.constant(true as const), pick: fc.nat() }) },
);

const action: fc.Arbitrary<Action> = fc.oneof(
    {
        weight: 6,
        arbitrary: fc.oneof(
            fc.record({
                do: fc.constant("register" as const),
                origin: fc.constant("user" as const),
                resendable: fc.oneof(
                    { weight: 3, arbitrary: fc.constant(true) },
                    fc.constant(false),
                ),
            }),
            fc.record({
                do: fc.constant("register" as const),
                origin: fc.constant("internal" as const),
                step: fc.constantFrom<HandshakeStep>("version", "authenticate", "restore"),
                stale,
            }),
            fc.record({
                do: fc.constant("register" as const),
                origin: fc.constant("socket" as const),
                stale,
            }),
        ),
    },
    { weight: 2, arbitrary: fc.record({ do: fc.constant("cancel" as const), pick: fc.nat() }) },
    {
        weight: 4,
        arbitrary: fc.record({
            do: fc.constant("reply" as const),
            pick: fc.nat(),
            ok: fc.oneof({ weight: 4, arbitrary: fc.constant(true) }, fc.constant(false)),
            stale,
        }),
    },
    { weight: 3, arbitrary: fc.constant({ do: "open" as const }) },
    {
        weight: 3,
        arbitrary: fc.record({
            do: fc.constant("connect" as const),
            restores: fc.nat(2),
            drop: fc.boolean(),
        }),
    },
    { weight: 2, arbitrary: fc.constant({ do: "peek" as const }) },
    {
        weight: 8,
        arbitrary: fc.record({
            do: fc.constant("send" as const),
            threw: fc.oneof({ weight: 6, arbitrary: fc.constant(false) }, fc.constant(true)),
            replay: fc.oneof({ weight: 6, arbitrary: fc.constant(false) }, fc.constant(true)),
            once: fc.oneof({ weight: 4, arbitrary: fc.constant(false) }, fc.constant(true)),
        }),
    },
    {
        weight: 3,
        arbitrary: fc.record({
            do: fc.constant("handshake-done" as const),
            stale,
            honesty: fc.constantFrom<Honesty>("honest", "honest", "drop-restore", "replay"),
        }),
    },
    { weight: 2, arbitrary: fc.record({ do: fc.constant("close" as const), stale }) },
    {
        weight: 1,
        arbitrary: fc.record({
            do: fc.constant("shutdown" as const),
            reason: fc.constantFrom("closed" as const, "reconnect-exhausted" as const),
        }),
    },
);

interface Seen<Owner> {
    readonly origin: "user" | "internal" | "socket";
    readonly step: HandshakeStep | undefined;
    /** The request the call was registered with. Each call has its own. */
    readonly request: Request;
    /** A user call whose request a resending machine writes again. */
    readonly resendable: boolean;
    /** The socket a call of the handshake, or a bound call, belongs to. */
    readonly socket: Generation<Owner> | undefined;
    writes: number;
    /** The socket that carried the call last, once it was written. */
    writtenTo: Generation<Owner> | undefined;
    /** Every socket that carried the call. */
    readonly writtenOn: Array<Generation<Owner>>;
    /** Its last write kept its request, so the machine may write it again on another socket. */
    kept: boolean;
    /** Its socket ended before its answer and the machine holds it to write again. */
    held: boolean;
    ends: number;
    toldSent: boolean | undefined;
    /** For a call of the handshake answered with a result: its evidence. */
    passed: Passed<Owner> | undefined;
}

/** The property, for machines made by `withMachine`, made to resend or not. */
export const callsProperty = (withMachine: WithMachine, resending: Resending = "never") =>
    fc.property(fc.array(action, { maxLength: 80, size: "max" }), (actions) =>
        withMachine(
            (machine) => run(machine, actions, resending),
            resending === "resend" ? { resend: resendable } : {},
        ),
    );

const run = <Owner>(
    machine: ConnectionMachine<Owner>,
    actions: ReadonlyArray<Action>,
    resending: Resending,
): void => {
    const seen = new Map<CallId<Owner>, Seen<Owner>>();
    const ids: Array<CallId<Owner>> = [];
    const generations: Array<Generation<Owner>> = [];
    /** Evidence given back in a handshake that finished. */
    const spent = new Set<Passed<Owner>>();
    /** Tickets that were used, and every ticket offered, to replay one. */
    const used: Array<Ticket<Owner>> = [];
    const offered: Array<Ticket<Owner>> = [];

    const seenOf = (id: CallId<Owner>): Seen<Owner> => {
        const call = seen.get(id);
        if (call === undefined) throw new Error("an unknown call");
        return call;
    };

    const apply = (commands: ReadonlyArray<Command<Owner>>) => {
        for (const command of commands) {
            if (command.kind !== "settle") continue;
            const call = seenOf(command.id);
            const outcome: Outcome = command.outcome;
            call.ends += 1;
            call.toldSent = outcome.sent;
            // The command names the origin of its call.
            expect(command.origin).toBe(call.origin);
            // A user call that lost its socket waits for the next one: it is never told so.
            if (call.origin === "user" && outcome.kind === "unavailable") {
                expect(outcome.reason).not.toBe("disconnected");
            }
            // Evidence only for a call of the handshake answered with a result, of its own step.
            if (command.passed !== undefined) {
                expect(call.origin).toBe("internal");
                expect(outcome.kind).toBe("result");
                expect<HandshakeStep | undefined>(command.passed.step).toBe(call.step);
                expect(command.passed.id).toBe(command.id);
                call.passed = command.passed;
            } else if (call.origin === "internal") {
                expect(outcome.kind).not.toBe("result");
            }
        }
    };

    const pick = <A>(from: ReadonlyArray<A>, index: number): A | undefined =>
        from.length === 0 ? undefined : from[index % from.length];

    const open = (): Generation<Owner> | undefined => {
        const state = machine.state;
        return state.phase === "handshaking" || state.phase === "ready"
            ? state.generation
            : undefined;
    };

    const currentOr = (choice: Stale): Generation<Owner> | undefined =>
        choice.use ? pick(generations, choice.pick) : open();

    /** The calls of this origin that have not ended and wait for a write. */
    const unsent = (origin: "user" | "internal" | "socket") =>
        [...seen.values()].filter(
            (call) => call.origin === origin && call.ends === 0 && (call.writes === 0 || call.held),
        );

    /** The calls written last to `socket` that wait for its answer. */
    const awaiting = (socket: Generation<Owner>): Array<Seen<Owner>> =>
        [...seen.values()].filter(
            (call) => call.writtenTo === socket && call.ends === 0 && !call.held,
        );

    /**
     * After a socket ended, of the calls that waited for its answer: each one kept is held to be
     * written again, and has not ended; every other was terminated, as sent.
     */
    const socketEnded = (waited: ReadonlyArray<Seen<Owner>>): void => {
        for (const call of waited) {
            if (call.kept) {
                expect(call.origin).toBe("user");
                expect(call.ends).toBe(0);
                call.held = true;
            } else {
                expect(call.ends).toBe(1);
                expect(call.toldSent).toBe(true);
            }
        }
    };

    /** Steps an input, checks that an ignored one changes nothing, and records a new socket. */
    const step = (input: Input<Owner>) => {
        const before = machine.state;
        const result = machine.step(input);
        if (result.accepted) apply(result.commands);
        else expect(machine.state).toEqual(before);
        const generation = open();
        if (generation !== undefined && !generations.includes(generation)) {
            generations.push(generation);
        }
        return result;
    };

    for (const next of actions) {
        switch (next.do) {
            case "register": {
                const own: Request =
                    next.origin === "user" && !next.resendable
                        ? { method: `once-${ids.length}` }
                        : { method: `call-${ids.length}` };
                const before = machine.state;
                let registration: ReturnType<ConnectionMachine<Owner>["register"]>;
                let socket: Generation<Owner> | undefined;
                if (next.origin === "user") {
                    registration = machine.register("user", own);
                } else if (next.origin === "socket") {
                    socket = currentOr(next.stale);
                    if (socket === undefined) break;
                    registration = machine.register("socket", own, socket);
                    // A bound call is queued to its socket while that socket is open, in either
                    // phase, and refused at any other time.
                    const open = before.phase === "handshaking" || before.phase === "ready";
                    expect(registration.accepted).toBe(open && before.generation === socket);
                } else {
                    socket = currentOr(next.stale);
                    if (socket === undefined) break;
                    registration = machine.register("internal", own, socket, next.step);
                    // A call of one socket's handshake is queued to that socket while its
                    // handshake runs, and refused at any other time.
                    const running = before.phase === "handshaking" && before.generation === socket;
                    expect(registration.accepted).toBe(running);
                }
                if (registration.accepted) {
                    expect(seen.has(registration.id)).toBe(false);
                    seen.set(registration.id, {
                        origin: next.origin,
                        step: next.origin === "internal" ? next.step : undefined,
                        request: own,
                        socket,
                        writes: 0,
                        writtenTo: undefined,
                        writtenOn: [],
                        kept: false,
                        held: false,
                        resendable: next.origin === "user" && next.resendable,
                        ends: 0,
                        toldSent: undefined,
                        passed: undefined,
                    });
                    ids.push(registration.id);
                } else if ("outcome" in registration) {
                    expect(machine.state.phase).toBe("closed");
                    expect(registration.outcome.sent).toBe(false);
                } else {
                    // Refused without an outcome: only a call of a socket, and nothing changed.
                    expect(next.origin).not.toBe("user");
                    expect(machine.state).toEqual(before);
                }
                break;
            }
            case "cancel": {
                const id = pick(ids, next.pick);
                if (id === undefined) break;
                const call = seenOf(id);
                const answer = machine.cancel(id);
                // The answer is what happened to the call, and nothing else.
                if (call.ends === 1) {
                    expect(answer).toEqual({ was: "settled" });
                } else if (call.writes >= 1) {
                    // A call held to be written again was written: its last socket is named.
                    expect<unknown>(answer).toEqual({
                        was: "written",
                        sent: true,
                        generation: call.writtenTo,
                    });
                } else {
                    expect(answer).toEqual({ was: "waiting", sent: false });
                }
                if (answer.was !== "settled") {
                    call.ends += 1;
                    call.toldSent = answer.sent;
                    call.held = false;
                }
                break;
            }
            case "reply": {
                const id = pick(ids, next.pick);
                const generation = currentOr(next.stale);
                if (id === undefined || generation === undefined) break;
                const call = seenOf(id);
                // A reply is taken only for a call written to the open socket that has not ended.
                const held =
                    open() === generation &&
                    call.writes >= 1 &&
                    !call.held &&
                    call.ends === 0 &&
                    call.writtenTo === generation;
                const result = step({
                    kind: "reply",
                    generation,
                    id,
                    reply: next.ok ? { ok: true, value: 1 } : { ok: false, error: 1 },
                });
                expect(result.accepted).toBe(held);
                break;
            }
            case "open":
                step({ kind: "socket-opened" });
                break;
            case "peek": {
                const ticket = machine.next();
                if (ticket !== undefined && !offered.includes(ticket)) offered.push(ticket);
                break;
            }
            case "connect": {
                if (machine.state.phase !== "connecting") break;
                step({ kind: "socket-opened" });
                const generation = open();
                if (generation === undefined) break;
                /** Registers, sends and answers one call of the handshake, giving its evidence. */
                const passStep = (handshakeStep: HandshakeStep): Passed<Owner> => {
                    const own: Request = { method: `call-${ids.length}` };
                    const registration = machine.register(
                        "internal",
                        own,
                        generation,
                        handshakeStep,
                    );
                    if (!registration.accepted)
                        throw new Error("a call of the handshake was refused");
                    seen.set(registration.id, {
                        origin: "internal",
                        step: handshakeStep,
                        request: own,
                        socket: generation,
                        writes: 0,
                        writtenTo: undefined,
                        writtenOn: [],
                        kept: false,
                        held: false,
                        resendable: false,
                        ends: 0,
                        toldSent: undefined,
                        passed: undefined,
                    });
                    ids.push(registration.id);
                    const ticket = machine.next();
                    if (ticket?.id !== registration.id) throw new Error("the call is not due");
                    expect(step({ kind: "send-attempted", ticket, threw: false }).accepted).toBe(
                        true,
                    );
                    const call = seenOf(ticket.id);
                    call.writes += 1;
                    call.writtenTo = generation;
                    call.writtenOn.push(generation);
                    used.push(ticket);
                    step({
                        kind: "reply",
                        generation,
                        id: ticket.id,
                        reply: { ok: true, value: 1 },
                    });
                    if (call.passed === undefined) throw new Error("no evidence");
                    return call.passed;
                };
                const version = passStep("version");
                const restored: Array<Passed<Owner, "restore">> = [];
                for (let index = 0; index < next.restores; index++) {
                    const passed = passStep("restore");
                    if (passed.step === "restore") restored.push(passed);
                }
                if (version.step !== "version") throw new Error("no evidence of the version");
                const done = {
                    kind: "handshake-done",
                    generation,
                    version,
                    authentication: "unauthenticated",
                } as const;
                if (next.drop && restored.length > 0) {
                    // Without the evidence of one restore call, the handshake does not finish.
                    expect(step({ ...done, restored: restored.slice(1) })).toEqual({
                        accepted: false,
                        ignored: "evidence",
                    });
                }
                expect(step({ ...done, restored }).accepted).toBe(true);
                spent.add(version);
                for (const passed of restored) spent.add(passed);
                // The phase was read as `connecting` above; it is read again here.
                expect<string>(machine.state.phase).toBe("ready");
                break;
            }
            case "send": {
                const state = machine.state;
                if (next.replay) {
                    // Every ticket used before, or offered on an older socket, is good for
                    // nothing: only the one the machine offers now is.
                    const current = machine.next();
                    // A ticket offered and never attempted, to replay after its socket ends.
                    if (current !== undefined && !offered.includes(current)) offered.push(current);
                    const socket = state.phase === "handshaking" || state.phase === "ready";
                    for (const old of offered) {
                        if (old === current) continue;
                        const result = step({
                            kind: "send-attempted",
                            ticket: old,
                            threw: next.threw,
                        });
                        expect(result).toEqual({
                            accepted: false,
                            ignored: socket ? "ticket" : "phase",
                        });
                    }
                    break;
                }
                const ticket = machine.next();
                if (state.phase !== "handshaking" && state.phase !== "ready") {
                    expect(ticket).toBeUndefined();
                    break;
                }
                const due = unsent(state.phase === "ready" ? "user" : "internal");
                const bound = unsent("socket").filter((call) => call.socket === state.generation);
                if (ticket === undefined) {
                    // Nothing is offered only when nothing is due on this socket.
                    expect(bound).toHaveLength(0);
                    if (state.phase === "ready") expect(due).toHaveLength(0);
                    else
                        expect(due.filter((call) => call.socket === state.generation)).toHaveLength(
                            0,
                        );
                    break;
                }
                // The same ticket until it is used.
                expect(machine.next()).toBe(ticket);
                const fresh = !offered.includes(ticket);
                if (fresh) offered.push(ticket);
                const call = seenOf(ticket.id);
                expect(call.ends).toBe(0);
                // Written before only when held to be written again, and never on this socket.
                if (call.writes > 0) expect(call.held).toBe(true);
                expect(call.writtenOn).not.toContain(state.generation);
                // A call written again is offered with the request it was registered with.
                expect(ticket.request).toBe(call.request);
                expect(ticket.generation).toBe(state.generation);
                // A user call is offered only once the machine is ready, and a call of the
                // handshake or a bound call only on its own socket. A bound call goes first.
                if (call.origin === "user") expect(state.phase).toBe("ready");
                else expect(call.socket).toBe(state.generation);
                // A ticket offered before stays the one offered, so only a new one shows the order.
                if (fresh && bound.length > 0) expect(call.origin).toBe("socket");
                const waited = awaiting(state.generation);
                const result = step({
                    kind: "send-attempted",
                    ticket,
                    threw: next.threw,
                    once: next.once,
                });
                expect(result.accepted).toBe(true);
                call.writes += 1;
                call.writtenTo = ticket.generation;
                call.writtenOn.push(ticket.generation);
                call.held = false;
                call.kept =
                    resending === "resend" &&
                    call.origin === "user" &&
                    call.resendable &&
                    !next.once;
                used.push(ticket);
                if (next.threw) {
                    // The socket ended: the attempted call is terminated as sent, or held to be
                    // written again when it was kept, as is every other call it carried.
                    expect(machine.state.phase).toBe("connecting");
                    socketEnded([...waited, call]);
                }
                break;
            }
            case "handshake-done": {
                const generation = currentOr(next.stale);
                if (generation === undefined) break;
                const state = machine.state;
                const current = state.phase === "handshaking" && state.generation === generation;
                const ofSocket = [...seen.values()].filter(
                    (call) => call.origin === "internal" && call.socket === generation,
                );
                const fresh = (step: HandshakeStep) =>
                    ofSocket
                        .map((call) => call.passed)
                        .filter(
                            (passed): passed is Passed<Owner> =>
                                passed !== undefined && passed.step === step && !spent.has(passed),
                        );
                const version = fresh("version")[0];
                const authentication = fresh("authenticate")[0];
                const restores = fresh("restore");
                const spentOne = [...spent][0];
                const outstanding = ofSocket.some((call) => call.ends === 0);
                const everyRestorePassed = ofSocket
                    .filter((call) => call.step === "restore")
                    .every((call) => call.passed !== undefined && !spent.has(call.passed));

                let given: ReadonlyArray<Passed<Owner, "restore">> = restores.filter(
                    (passed): passed is Passed<Owner, "restore"> => passed.step === "restore",
                );
                let versionGiven = version;
                if (next.honesty === "drop-restore") {
                    if (given.length === 0) break;
                    given = given.slice(1);
                } else if (next.honesty === "replay") {
                    if (spentOne === undefined || spentOne.step !== "version") break;
                    versionGiven = spentOne;
                }
                if (versionGiven === undefined || versionGiven.step !== "version") break;
                const result = step({
                    kind: "handshake-done",
                    generation,
                    version: versionGiven,
                    authentication:
                        authentication?.step === "authenticate"
                            ? authentication
                            : "unauthenticated",
                    restored: given,
                });
                // The handshake finishes only on this socket, with nothing outstanding, and on
                // fresh evidence of every step it gives and of every restore call.
                const finishes =
                    current && !outstanding && next.honesty === "honest" && everyRestorePassed;
                expect(result.accepted).toBe(finishes);
                if (current && !outstanding && !finishes) {
                    expect(result).toEqual({ accepted: false, ignored: "evidence" });
                }
                if (result.accepted) {
                    expect(machine.state.phase).toBe("ready");
                    spent.add(versionGiven);
                    if (authentication !== undefined) spent.add(authentication);
                    for (const passed of given) spent.add(passed);
                }
                break;
            }
            case "close": {
                const generation = currentOr(next.stale);
                if (generation === undefined) break;
                // A close is taken only from the socket that is open.
                const live = open() === generation;
                const before = machine.state;
                const waited = awaiting(generation);
                const result = step({ kind: "socket-closed", generation });
                // A stale close is not accepted: it names a socket that is not the open one.
                expect(result.accepted).toBe(live);
                if (live) {
                    expect(machine.state.phase).toBe("connecting");
                    socketEnded(waited);
                } else {
                    expect(result).toEqual({
                        accepted: false,
                        ignored: open() === undefined ? "phase" : "generation",
                    });
                    expect(machine.state).toEqual(before);
                }
                break;
            }
            case "shutdown":
                step({ kind: "shutdown", reason: next.reason });
                for (const call of seen.values()) call.held = false;
                break;
        }

        // After every action: nothing was written twice to one socket, nor at all without
        // `resend`, nothing ended twice, and only a user call is written more than once.
        for (const call of seen.values()) {
            expect(new Set(call.writtenOn).size).toBe(call.writtenOn.length);
            if (resending === "never" || call.origin !== "user") {
                expect(call.writes).toBeLessThanOrEqual(1);
            }
            expect(call.ends).toBeLessThanOrEqual(1);
            if (call.held) expect(call.ends).toBe(0);
        }
    }

    // Closing ends whatever is left.
    step({ kind: "shutdown", reason: "closed" });
    expect(machine.state.phase).toBe("closed");

    for (const call of seen.values()) {
        if (resending === "never") expect(call.writes).toBeLessThanOrEqual(1);
        expect(call.ends).toBe(1);
        // What the call was told about delivery is what happened: written, on any socket, or not.
        expect(call.toldSent).toBe(call.writes >= 1);
    }
};

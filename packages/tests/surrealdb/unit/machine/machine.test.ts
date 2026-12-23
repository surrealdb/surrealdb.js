/**
 * Run-time tests of the connection machine. No network, no timers.
 *
 * The types already prove that a written call cannot be offered again, that a call becomes written
 * only from the ticket of its attempt, that a user call cannot pass the gate of the handshake,
 * that the values of one machine fit no other, that the handshake finishes only on evidence of the
 * right steps, and that an outcome cannot misreport delivery (`typecheck/machine/connection.ts`).
 * These tests cover what a type cannot: the order of events, the identity of a ticket and of
 * evidence, and that across any sequence of inputs no call is written twice and every call settles
 * once. Each test names the check of `v3/TYPES.md`, "What types do not prove", that it covers.
 */
import { describe, expect, test } from "bun:test";
import {
    type CallId,
    type Command,
    type ConnectionMachine,
    type Generation,
    type HandshakeStep,
    type Input,
    type Passed,
    type Request,
    type Ticket,
    withMachine,
} from "@surrealdb/connection";
import fc from "fast-check";
import { callsProperty } from "./property.ts";

const request: Request = { method: "ping" };

/** The commands of a step that must have been accepted. */
const commandsOf = <Owner>(machine: ConnectionMachine<Owner>, input: Input<Owner>) => {
    const step = machine.step(input);
    if (!step.accepted) throw new Error(`ignored: ${step.ignored}`);
    return step.commands;
};

/** The generation of a machine that must have a socket. */
const generationOf = <Owner>(machine: ConnectionMachine<Owner>): Generation<Owner> => {
    const state = machine.state;
    if (state.phase !== "handshaking" && state.phase !== "ready") throw new Error("no socket");
    return state.generation;
};

/** A user call that must have been accepted. */
const user = <Owner>(machine: ConnectionMachine<Owner>, method = "ping"): CallId<Owner> => {
    const registration = machine.register("user", { method });
    if (!registration.accepted) throw new Error("refused");
    return registration.id;
};

/** A call of the open handshake, for a step, that must have been accepted. */
const internal = <Owner>(machine: ConnectionMachine<Owner>, step: HandshakeStep): CallId<Owner> => {
    const registration = machine.register("internal", request, generationOf(machine), step);
    if (!registration.accepted) throw new Error("refused");
    return registration.id;
};

/** Sends the ticket that is due, as a driver whose `send` returned or threw. */
const send = <Owner>(machine: ConnectionMachine<Owner>, threw = false) => {
    const ticket = machine.next();
    if (ticket === undefined) throw new Error("nothing due");
    return { ticket, commands: commandsOf(machine, { kind: "send-attempted", ticket, threw }) };
};

/** Answers a call of the open socket, and returns the commands. */
const answer = <Owner>(machine: ConnectionMachine<Owner>, id: CallId<Owner>, ok = true) =>
    commandsOf(machine, {
        kind: "reply",
        generation: generationOf(machine),
        id,
        reply: ok ? { ok: true, value: 1 } : { ok: false, error: 1 },
    });

/** The evidence a settle command carries, which must be there. */
const evidenceOf = <Owner>(commands: ReadonlyArray<Command<Owner>>): Passed<Owner> => {
    const [settle] = commands;
    if (settle?.kind !== "settle" || settle.passed === undefined) throw new Error("no evidence");
    return settle.passed;
};

/** Runs one step of the handshake: registers a call, sends it, answers it with a result. */
const pass = <Owner>(machine: ConnectionMachine<Owner>, step: HandshakeStep): Passed<Owner> => {
    const id = internal(machine, step);
    send(machine);
    return evidenceOf(answer(machine, id));
};

/** Opens a socket and runs the version check, giving its evidence. */
const opened = <Owner>(machine: ConnectionMachine<Owner>) => {
    commandsOf(machine, { kind: "socket-opened" });
    const version = pass(machine, "version");
    if (version.step !== "version") throw new Error("not the version's evidence");
    return { generation: generationOf(machine), version };
};

/** Takes a machine to the ready phase, unauthenticated, with nothing to restore. */
const toReady = <Owner>(machine: ConnectionMachine<Owner>) => {
    const { generation, version } = opened(machine);
    commandsOf(machine, {
        kind: "handshake-done",
        generation,
        version,
        authentication: "unauthenticated",
        restored: [],
    });
    return generation;
};

const kinds = <Owner>(commands: ReadonlyArray<Command<Owner>>) =>
    commands.map((command) => command.kind);

const outcomes = <Owner>(commands: ReadonlyArray<Command<Owner>>) =>
    commands.flatMap((command) => (command.kind === "settle" ? [command.outcome] : []));

describe("decision 16: phases and gating", () => {
    test("a machine starts connecting, with no generation", () =>
        withMachine((machine) => {
            expect(machine.state).toEqual({ phase: "connecting" });
            expect(machine.next()).toBeUndefined();
        }));

    test("a user call waits until ready, then is offered once and written once", () =>
        withMachine((machine) => {
            const id = user(machine);
            const { generation, version } = opened(machine);
            // The handshake is running: only its own calls are offered.
            expect(machine.next()).toBeUndefined();
            commandsOf(machine, {
                kind: "handshake-done",
                generation,
                version,
                authentication: "unauthenticated",
                restored: [],
            });
            const { ticket } = send(machine);
            expect(ticket.id).toBe(id);
            expect(ticket.generation).toBe(generation);
            expect(machine.next()).toBeUndefined();
            expect(machine.cancel(id)).toEqual({ was: "written", sent: true, generation });
        }));

    test("waiting calls are offered in the order they were registered, one at a time", () =>
        withMachine((machine) => {
            const first = user(machine, "first");
            const second = user(machine, "second");
            toReady(machine);
            const offered = machine.next();
            expect(offered?.id).toBe(first);
            // The same ticket until its attempt is reported.
            expect(machine.next()).toBe(offered);
            send(machine);
            expect(send(machine).ticket.id).toBe(second);
        }));

    test("an internal call is refused without the socket of its handshake, and no id is made", () =>
        withMachine((machine) => {
            // type assertion: a made-up socket, as a driver that is wrong would give one
            const fake = 1 as Generation<never> as never;
            expect(machine.register("internal", request, fake, "version")).toEqual({
                accepted: false,
                ignored: "phase",
            });
            commandsOf(machine, { kind: "socket-opened" });
            const first = generationOf(machine);
            commandsOf(machine, { kind: "socket-closed", generation: first });
            commandsOf(machine, { kind: "socket-opened" });
            expect(machine.register("internal", request, first, "version")).toEqual({
                accepted: false,
                ignored: "generation",
            });
            // The next id made is the first: none was made for the refused calls.
            // type assertion: the number the first id has, to compare with
            expect(internal(machine, "version")).toBe(1 as CallId<never> as never);
        }));

    test("ids and generations are never made twice", () =>
        withMachine((machine) => {
            const ids = new Set<number>();
            const sockets = new Set<number>();
            for (let round = 0; round < 50; round++) {
                commandsOf(machine, { kind: "socket-opened" });
                sockets.add(generationOf(machine));
                ids.add(user(machine));
                ids.add(internal(machine, "version"));
                commandsOf(machine, { kind: "socket-closed", generation: generationOf(machine) });
            }
            expect(ids.size).toBe(100);
            expect(sockets.size).toBe(50);
        }));

    test("stale-input: an input outside its phase is ignored and changes nothing", () =>
        withMachine((machine) => {
            const before = machine.state;
            // type assertion: a made-up socket, as a driver that is wrong would give one
            const fake = 1 as Generation<never> as never;
            expect(machine.step({ kind: "socket-closed", generation: fake })).toEqual({
                accepted: false,
                ignored: "phase",
            });
            expect(machine.state).toEqual(before);
        }));

    test("stale-input: an input from an older socket is ignored", () =>
        withMachine((machine) => {
            commandsOf(machine, { kind: "socket-opened" });
            const old = generationOf(machine);
            commandsOf(machine, { kind: "socket-closed", generation: old });
            commandsOf(machine, { kind: "socket-opened" });
            expect(machine.step({ kind: "socket-closed", generation: old })).toEqual({
                accepted: false,
                ignored: "generation",
            });
            expect(generationOf(machine)).not.toBe(old);
        }));

    test("stale-input: a reply to a call the machine does not hold is ignored", () =>
        withMachine((machine) => {
            toReady(machine);
            const id = user(machine);
            send(machine);
            answer(machine, id);
            expect(
                machine.step({
                    kind: "reply",
                    generation: generationOf(machine),
                    id,
                    reply: { ok: true, value: 2 },
                }),
            ).toEqual({ accepted: false, ignored: "unknown-call" });
        }));
});

describe("stale-input and frozen: what the socket before says, and every answer", () => {
    test("stale-input: a late close or reply from the socket before does not touch the open one's calls", () =>
        withMachine((machine) => {
            commandsOf(machine, { kind: "socket-opened" });
            const old = generationOf(machine);
            commandsOf(machine, { kind: "socket-closed", generation: old });
            const current = toReady(machine);
            const id = user(machine);
            send(machine);
            expect(machine.step({ kind: "socket-closed", generation: old })).toEqual({
                accepted: false,
                ignored: "generation",
            });
            expect(
                machine.step({ kind: "reply", generation: old, id, reply: { ok: true, value: 1 } }),
            ).toEqual({ accepted: false, ignored: "generation" });
            expect(machine.state).toEqual({ phase: "ready", generation: current });
            expect(machine.cancel(id)).toEqual({ was: "written", sent: true, generation: current });
        }));

    test("frozen: tickets, commands, evidence and every answer of the machine are frozen", () =>
        withMachine((machine) => {
            // type assertion: a made-up socket and call, as a driver that is wrong would give them
            const made = { generation: 1 as never, id: 1 as never };
            const refusal = machine.step({
                kind: "reply",
                ...made,
                reply: { ok: true, value: 1 },
            });
            expect(Object.isFrozen(refusal)).toBe(true);
            const generation = toReady(machine);
            const id = user(machine);
            expect(Object.isFrozen(machine.register("user", request))).toBe(true);
            const ticket = machine.next();
            expect(Object.isFrozen(ticket)).toBe(true);
            const { commands } = send(machine);
            expect(Object.isFrozen(commands)).toBe(true);
            expect(Object.isFrozen(machine.state)).toBe(true);
            const cancelled = machine.cancel(id);
            expect(Object.isFrozen(cancelled)).toBe(true);
            const settled = machine.cancel(id);
            expect(Object.isFrozen(settled)).toBe(true);
            const ended = commandsOf(machine, { kind: "shutdown", reason: "closed" });
            expect(Object.isFrozen(ended)).toBe(true);
            for (const command of ended) expect(Object.isFrozen(command)).toBe(true);
            const after = machine.register("user", request);
            expect(Object.isFrozen(after)).toBe(true);
            if (after.accepted) throw new Error("accepted after closing");
            if ("outcome" in after) expect(Object.isFrozen(after.outcome)).toBe(true);
            void generation;
        }));
});

describe("decision 18: a call is written only through its send attempt", () => {
    test("a registered call that was never attempted is not sent when its socket ends", () =>
        withMachine((machine) => {
            const generation = toReady(machine);
            const id = user(machine);
            // Offered but never attempted: the frame did not reach the socket.
            machine.next();
            const commands = commandsOf(machine, { kind: "socket-closed", generation });
            expect(commands).toEqual([]);
            expect(machine.cancel(id)).toEqual({ was: "waiting", sent: false });
        }));

    test("send-honest: with two frames due, a send that throws ends the first as sent and keeps the second waiting", () =>
        withMachine((machine) => {
            const generation = toReady(machine);
            const first = user(machine, "first");
            const second = user(machine, "second");
            const { commands } = send(machine, true);
            expect(kinds(commands)).toEqual(["settle", "close-socket"]);
            expect(outcomes(commands)).toEqual([
                { kind: "terminated", sent: true, reason: "disconnected" },
            ]);
            expect(commands[1]).toEqual({
                kind: "close-socket",
                generation,
                reason: "send-failed",
            });
            expect(machine.state).toEqual({ phase: "connecting" });
            expect(machine.cancel(first)).toEqual({ was: "settled" });
            // The second never had its attempt: it waits for the next socket, and is sent there.
            toReady(machine);
            expect(send(machine).ticket.id).toBe(second);
        }));

    test("a send of the handshake that throws ends its socket; its other calls cannot move to another", () =>
        withMachine((machine) => {
            commandsOf(machine, { kind: "socket-opened" });
            const waiting = user(machine);
            internal(machine, "version");
            internal(machine, "authenticate");
            const { commands } = send(machine, true);
            expect(outcomes(commands)).toEqual([
                { kind: "terminated", sent: true, reason: "disconnected" },
                { kind: "unavailable", sent: false, reason: "disconnected" },
            ]);
            expect(machine.cancel(waiting)).toEqual({ was: "waiting", sent: false });
        }));

    test("ticket-identity: a ticket is good once, and only the one offered last", () =>
        withMachine((machine) => {
            toReady(machine);
            user(machine);
            user(machine);
            const { ticket } = send(machine);
            expect(machine.step({ kind: "send-attempted", ticket, threw: false })).toEqual({
                accepted: false,
                ignored: "ticket",
            });
            // A copy that the types take for a ticket, with no assertion, is not one.
            const due = machine.next();
            if (due === undefined) throw new Error("nothing due");
            const copy: typeof due = Object.assign({}, due);
            expect(machine.step({ kind: "send-attempted", ticket: copy, threw: false })).toEqual({
                accepted: false,
                ignored: "ticket",
            });
            expect(
                machine.step({ kind: "send-attempted", ticket: due, threw: false }).accepted,
            ).toBe(true);
        }));

    test("ticket-identity: the ticket of a call that was withdrawn is good for nothing", () =>
        withMachine((machine) => {
            toReady(machine);
            const id = user(machine);
            const ticket = machine.next();
            if (ticket === undefined) throw new Error("nothing due");
            expect(machine.cancel(id)).toEqual({ was: "waiting", sent: false });
            expect(machine.step({ kind: "send-attempted", ticket, threw: false })).toEqual({
                accepted: false,
                ignored: "ticket",
            });
            expect(machine.next()).toBeUndefined();
        }));

    test("ticket-identity: a ticket of an older socket is ignored on the next", () =>
        withMachine((machine) => {
            const generation = toReady(machine);
            user(machine);
            const ticket = machine.next();
            if (ticket === undefined) throw new Error("nothing due");
            commandsOf(machine, { kind: "socket-closed", generation });
            toReady(machine);
            expect(machine.step({ kind: "send-attempted", ticket, threw: false })).toEqual({
                accepted: false,
                ignored: "ticket",
            });
        }));

    test("machine-owner: a ticket of another machine is ignored", () =>
        withMachine((first) =>
            withMachine((second) => {
                toReady(first);
                toReady(second);
                user(first);
                user(second);
                const foreign = first.next();
                // The types refuse this; an assertion stands for a value from JavaScript.
                // type assertion: a ticket whose owner is erased, as one from JavaScript would be
                const erased = foreign as Ticket<unknown> as never;
                expect(
                    second.step({ kind: "send-attempted", ticket: erased, threw: false }),
                ).toEqual({ accepted: false, ignored: "ticket" });
            }),
        ));
});

describe("decision 31: the phase becomes ready only on evidence", () => {
    test("evidence comes only with a result for a call of the handshake", () =>
        withMachine((machine) => {
            commandsOf(machine, { kind: "socket-opened" });
            const refused = internal(machine, "authenticate");
            send(machine);
            const [settle] = answer(machine, refused, false);
            expect(settle?.kind === "settle" ? settle.passed : "none").toBeUndefined();
            const version = pass(machine, "version");
            expect(version.step).toBe("version");
            expect(Object.isFrozen(version)).toBe(true);
        }));

    test("the handshake does not finish while one of its calls has no answer, or is not sent", () =>
        withMachine((machine) => {
            const { generation, version } = opened(machine);
            if (version.step !== "version") throw new Error("not the version's evidence");
            const done = {
                kind: "handshake-done",
                generation,
                version,
                authentication: "unauthenticated",
                restored: [],
            } as const;
            internal(machine, "authenticate");
            expect(machine.step(done)).toEqual({ accepted: false, ignored: "unanswered" });
            send(machine);
            expect(machine.step(done)).toEqual({ accepted: false, ignored: "unanswered" });
        }));

    test("evidence-identity: a restore call cancelled gives no evidence, and the handshake cannot finish", () =>
        withMachine((machine) => {
            const { generation, version } = opened(machine);
            if (version.step !== "version") throw new Error("not the version's evidence");
            const restore = internal(machine, "restore");
            send(machine);
            expect(machine.cancel(restore).was).toBe("written");
            expect(
                machine.step({
                    kind: "handshake-done",
                    generation,
                    version,
                    authentication: "unauthenticated",
                    restored: [],
                }),
            ).toEqual({ accepted: false, ignored: "evidence" });
            expect(machine.state.phase).toBe("handshaking");
        }));

    test("evidence-identity: every restore call must be among the evidence", () =>
        withMachine((machine) => {
            const { generation, version } = opened(machine);
            if (version.step !== "version") throw new Error("not the version's evidence");
            const first = pass(machine, "restore");
            const second = pass(machine, "restore");
            if (first.step !== "restore" || second.step !== "restore") throw new Error("step");
            const done = {
                kind: "handshake-done",
                generation,
                version,
                authentication: "unauthenticated",
            } as const;
            expect(machine.step({ ...done, restored: [first] })).toEqual({
                accepted: false,
                ignored: "evidence",
            });
            expect(machine.step({ ...done, restored: [first, first] })).toEqual({
                accepted: false,
                ignored: "evidence",
            });
            expect(machine.step({ ...done, restored: [first, second] }).accepted).toBe(true);
            expect(machine.state.phase).toBe("ready");
        }));

    test("evidence-identity: evidence of an older socket, or used already, does not finish a handshake", () =>
        withMachine((machine) => {
            const { generation: old, version: oldVersion } = opened(machine);
            if (oldVersion.step !== "version") throw new Error("not the version's evidence");
            commandsOf(machine, {
                kind: "handshake-done",
                generation: old,
                version: oldVersion,
                authentication: "unauthenticated",
                restored: [],
            });
            commandsOf(machine, { kind: "socket-closed", generation: old });
            commandsOf(machine, { kind: "socket-opened" });
            expect(
                machine.step({
                    kind: "handshake-done",
                    generation: generationOf(machine),
                    version: oldVersion,
                    authentication: "unauthenticated",
                    restored: [],
                }),
            ).toEqual({ accepted: false, ignored: "evidence" });
        }));

    test("evidence-identity: evidence of one step is not taken for another's when the types are erased", () =>
        withMachine((machine) => {
            const { generation } = opened(machine);
            const authenticated = pass(machine, "authenticate");
            // type assertion: evidence whose step is erased, as one from JavaScript would be
            const erasedStep = authenticated as never;
            expect(
                machine.step({
                    kind: "handshake-done",
                    generation,
                    version: erasedStep,
                    authentication: "unauthenticated",
                    restored: [],
                }),
            ).toEqual({ accepted: false, ignored: "evidence" });
        }));

    test("machine-owner: evidence of another machine is ignored", () =>
        withMachine((first) =>
            withMachine((second) => {
                const { version } = opened(first);
                // type assertion: evidence whose owner is erased, as one from JavaScript would be
                const erasedOwner = version as never;
                const { generation } = opened(second);
                expect(
                    second.step({
                        kind: "handshake-done",
                        generation,
                        version: erasedOwner,
                        authentication: "unauthenticated",
                        restored: [],
                    }),
                ).toEqual({ accepted: false, ignored: "evidence" });
            }),
        ));
});

describe("decision 17: nothing written is written again", () => {
    test("a call written to a socket that ends is terminated, not written to the next", () =>
        withMachine((machine) => {
            const generation = toReady(machine);
            const id = user(machine);
            send(machine);
            const commands = commandsOf(machine, { kind: "socket-closed", generation });
            expect(outcomes(commands)).toEqual([
                { kind: "terminated", sent: true, reason: "disconnected" },
            ]);
            toReady(machine);
            expect(machine.next()).toBeUndefined();
            expect(machine.cancel(id)).toEqual({ was: "settled" });
        }));

    test("a server error is an outcome of a call that was sent", () =>
        withMachine((machine) => {
            toReady(machine);
            const id = user(machine);
            send(machine);
            expect(outcomes(answer(machine, id, false))).toEqual([
                { kind: "server-error", sent: true, error: 1 },
            ]);
        }));
});

describe("decision 22: closing", () => {
    test("a written call is terminated and a call that was not attempted is unavailable", () =>
        withMachine((machine) => {
            toReady(machine);
            user(machine);
            send(machine);
            user(machine);
            const commands = commandsOf(machine, { kind: "shutdown", reason: "closed" });
            expect(kinds(commands)).toEqual(["settle", "settle", "close-socket"]);
            expect(outcomes(commands)).toEqual([
                { kind: "terminated", sent: true, reason: "closed" },
                { kind: "unavailable", sent: false, reason: "closed" },
            ]);
        }));

    test("when reconnecting gives up, waiting calls say so", () =>
        withMachine((machine) => {
            user(machine);
            const commands = commandsOf(machine, {
                kind: "shutdown",
                reason: "reconnect-exhausted",
            });
            expect(outcomes(commands)).toEqual([
                { kind: "unavailable", sent: false, reason: "reconnect-exhausted" },
            ]);
        }));

    test(
        "every call is settled at shutdown however many wait",
        () =>
            withMachine((machine) => {
                commandsOf(machine, { kind: "socket-opened" });
                // Enough to overflow the stack if the commands were spread into one call's arguments:
                // Bun refuses a spread of a million arguments, so two million keeps a margin.
                const count = 2_000_000;
                for (let index = 0; index < count; index++) machine.register("user", request);
                const commands = commandsOf(machine, { kind: "shutdown", reason: "closed" });
                expect(commands).toHaveLength(count + 1);
                expect(commands[count - 1]).toMatchObject({
                    kind: "settle",
                    outcome: { kind: "unavailable", sent: false },
                });
            }),
        // About a second alone; the limit fits the work on a machine that runs every suite at once.
        60_000,
    );

    test("frozen: an outcome cannot be changed through a mutable view of it", () =>
        withMachine((machine) => {
            const generation = toReady(machine);
            user(machine);
            send(machine);
            const [settle] = commandsOf(machine, { kind: "socket-closed", generation });
            if (settle?.kind !== "settle") throw new Error("not settled");
            const view: { sent: boolean } = settle.outcome;
            expect(() => {
                view.sent = false;
            }).toThrow(TypeError);
            expect(settle.outcome.sent).toBe(true);
            expect(Object.isFrozen(settle)).toBe(true);
        }));

    test("a call made after closing is refused at once, and no id is made", () =>
        withMachine((machine) => {
            commandsOf(machine, { kind: "shutdown", reason: "closed" });
            expect(machine.register("user", request)).toEqual({
                accepted: false,
                outcome: { kind: "unavailable", sent: false, reason: "closed" },
            });
            expect(machine.step({ kind: "socket-opened" })).toEqual({
                accepted: false,
                ignored: "phase",
            });
            expect(machine.next()).toBeUndefined();
        }));
});

describe("decisions 16, 17, 18, 22 and 31: the property", () => {
    test("once: no call is written twice, every call ends once, and delivery is reported as it was", () => {
        // The seed is fixed, as for every property of the connection: see `whole.test.ts`.
        fc.assert(callsProperty(withMachine), { numRuns: 2000, seed: 31 });
    });

    test("with resend: a user call is written once on each socket, only again when kept, and is never told it was not sent once written", () => {
        fc.assert(callsProperty(withMachine, "resend"), { numRuns: 2000, seed: 31 });
    });
});

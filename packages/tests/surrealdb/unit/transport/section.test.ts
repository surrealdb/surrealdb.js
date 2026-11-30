/**
 * The synchronous section of decision 18, over the real connection of `withConnection` and a
 * sink that records.
 *
 * The types say that every command handler does its work in its own turn
 * (`typecheck/transport/section.ts`). These tests cover the order of what happens, which a type
 * cannot: one write is handed to the socket at a time and reported in the same turn, an input
 * that arrives while a step is applied runs before the next write, and a `send` that throws ends
 * the socket without misreporting the calls that never reached it. Frames are real: the
 * connection frames each request, and the test answers it as a server would.
 */
import { describe, expect, test } from "bun:test";
import {
    type CallId,
    type Connection,
    type ConnectionInput,
    type Generation,
    heartbeatConfig,
    type Instant,
    instantOf,
    type Outcome,
    type Passed,
    type Request,
    type Write,
    withConnection,
} from "@surrealdb/connection";
import * as Sqon from "@surrealdb/sqon";
import {
    make,
    type Refused,
    type Section,
    type Sent,
    type Sink,
} from "../../../../sdk/src/internal/section.ts";

const codec = new Sqon.CborCodec({});
const request: Request = { method: "query", params: ["RETURN 1"] };

/** A write's frame, as a server reads it. */
interface Frame {
    readonly id: unknown;
    readonly method: string;
}

const frameOf = <Owner>(write: Write<Owner>): Frame => {
    const decoded = codec.decode<Record<string, unknown>>(write.bytes);
    return { id: decoded.id, method: String(decoded.method) };
};

/** What the sink saw. */
interface Recorded<Owner> {
    readonly log: Array<string>;
    readonly outcomes: Map<CallId<Owner>, Outcome>;
    /** Every write handed to the socket, the handshake's included. */
    readonly sent: Array<Write<Owner>>;
    readonly refused: Array<readonly [CallId<Owner>, Refused<string>["kind"]]>;
    readonly evidence: Array<Passed<Owner>>;
    readonly ignored: Array<string>;
}

interface Hooks<Owner> {
    /** Runs inside `send`, before it returns. It may throw, or say what `send` did instead. */
    readonly onSend?: (write: Write<Owner>, section: Section<Owner>) => Sent<string> | undefined;
    /** Runs inside the `close-socket` the connection gives. */
    readonly onClose?: (section: Section<Owner>) => void;
}

interface Harness<Owner> extends Recorded<Owner> {
    readonly section: Section<Owner>;
}

const at = (): Instant => {
    const now = instantOf(0);
    if (now === undefined) throw new Error("no instant");
    return now;
};

/** A section over a connection, with a sink whose `send` the test can make throw or re-enter. */
const harness = <Owner>(
    connection: Connection<Owner>,
    hooks: Hooks<Owner> = {},
): Harness<Owner> => {
    const recorded: Recorded<Owner> = {
        log: [],
        outcomes: new Map(),
        sent: [],
        refused: [],
        evidence: [],
        ignored: [],
    };
    // The sink is made before the section it belongs to, so it reaches the section through this.
    const made: { section?: Section<Owner> } = {};
    const sink: Sink<Owner, string> = {
        send: (write) => {
            recorded.log.push(`send ${write.id}`);
            let instead: Sent<string> | undefined;
            try {
                if (made.section !== undefined) instead = hooks.onSend?.(write, made.section);
            } catch {
                return { kind: "threw" };
            }
            if (instead !== undefined) return instead;
            recorded.sent.push(write);
            return { kind: "returned" };
        },
        refused: (id, why) => {
            recorded.log.push(`refused ${id} ${why.kind}`);
            recorded.refused.push([id, why.kind]);
            return undefined;
        },
        command: (command) => {
            switch (command.kind) {
                case "settle":
                    recorded.log.push(`settle ${command.id} ${command.outcome.kind}`);
                    recorded.outcomes.set(command.id, command.outcome);
                    if (command.passed !== undefined) recorded.evidence.push(command.passed);
                    return undefined;
                case "close-socket":
                    recorded.log.push(`close ${command.generation} ${command.reason}`);
                    if (made.section !== undefined) hooks.onClose?.(made.section);
                    return undefined;
                default:
                    recorded.log.push(command.kind);
                    return undefined;
            }
        },
        ignored: (input, why) => {
            recorded.ignored.push(`${input.kind}: ${why}`);
            return undefined;
        },
    };
    const section = make(connection, sink, at);
    made.section = section;
    return { ...recorded, section };
};

/** A test body that runs with a new connection, whose owner only the body can name. */
const inConnection = (body: <Owner>(connection: Connection<Owner>) => void) => (): void => {
    const heartbeat = heartbeatConfig(0, 10_000);
    if (heartbeat === undefined) throw new Error("no heartbeat");
    withConnection(
        { codecs: { cbor: codec }, values: Sqon, heartbeat },
        <Owner>(connection: Connection<Owner>) => body<Owner>(connection),
    );
};

const generationOf = <Owner>(section: Section<Owner>): Generation<Owner> => {
    const state = section.state();
    if (state.phase !== "handshaking" && state.phase !== "ready") throw new Error("no socket");
    return state.generation;
};

const user = <Owner>(section: Section<Owner>, made: Request = request): CallId<Owner> => {
    const registration = section.register("user", made);
    if (!registration.accepted) throw new Error("refused");
    return registration.id;
};

/** The server's answer to a write, as the socket hands it over. */
const reply = <Owner>(write: Write<Owner>, value: unknown): ConnectionInput<Owner> => ({
    kind: "frame",
    generation: write.generation,
    data: codec.encode({ id: frameOf(write).id, result: value }),
    at: at(),
});

const opened = <Owner>(): ConnectionInput<Owner> => ({
    kind: "socket-opened",
    protocol: "",
    at: at(),
});

/** Finishes the handshake of the open socket: the version call, answered, and its evidence. */
const shakeHands = <Owner>(h: Harness<Owner>): void => {
    const generation = generationOf(h.section);
    const version = h.section.register("internal", { method: "version" }, generation, "version");
    if (!version.accepted) throw new Error("refused");
    const write = h.sent.find((each) => each.id === version.id);
    if (write === undefined) throw new Error("version not sent");
    h.section.input(reply(write, "surrealdb-2.2.0"));
    const passed = h.evidence.find((each) => each.id === version.id);
    if (passed === undefined || passed.step !== "version") throw new Error("no evidence");
    h.section.input({
        kind: "handshake-done",
        generation,
        version: passed,
        authentication: "unauthenticated",
        restored: [],
    });
};

/** Opens a socket and finishes its handshake. */
const ready = <Owner>(h: Harness<Owner>): Generation<Owner> => {
    h.section.input(opened());
    const generation = generationOf(h.section);
    shakeHands(h);
    return generation;
};

/** The user calls handed to the socket of `generation`, in order. */
const sentOn = <Owner>(h: Harness<Owner>, generation: Generation<Owner>): Array<CallId<Owner>> =>
    h.sent
        .filter((write) => frameOf(write).method === "query" && write.generation === generation)
        .map((write) => write.id);

describe("decision 18: one synchronous section", () => {
    test(
        "a call is handed to the socket in the turn it is registered, once ready",
        inConnection((connection) => {
            const h = harness(connection);
            const g = ready(h);
            const id = user(h.section);
            expect(sentOn(h, g)).toEqual([id]);
        }),
    );

    test(
        "a call made before the handshake is handed over only after it, once",
        inConnection((connection) => {
            const h = harness(connection);
            h.section.input(opened());
            const g = generationOf(h.section);
            const early = user(h.section);
            expect(sentOn(h, g)).toEqual([]);
            shakeHands(h);
            expect(sentOn(h, g)).toEqual([early]);
        }),
    );

    test(
        "an answer that arrives while a write is sent runs before the next write",
        inConnection((connection) => {
            let reentered = false;
            const h = harness(connection, {
                onSend: (write, inner) => {
                    // A socket that answers from inside `send`: the answer is an input of its own.
                    if (reentered || frameOf(write).method !== "query") return undefined;
                    reentered = true;
                    const entered = inner.input(reply(write, 1));
                    h.log.push(`re-entered: ${entered}`);
                    return undefined;
                },
            });
            h.section.input(opened());
            const first = user(h.section);
            const second = user(h.section);
            shakeHands(h);
            // The answer was queued inside the first send, and stepped before the second write.
            expect(h.log.slice(-4)).toEqual([
                `send ${first}`,
                "re-entered: queued",
                `settle ${first} result`,
                `send ${second}`,
            ]);
        }),
    );

    test(
        "a send that throws: the call is terminated as sent, the rest wait for the next socket",
        inConnection((connection) => {
            let throws = true;
            const h = harness(connection, {
                onSend: (write) => {
                    if (frameOf(write).method === "query" && throws) {
                        throws = false;
                        throw new Error("socket gone");
                    }
                    return undefined;
                },
            });
            h.section.input(opened());
            const g1 = generationOf(h.section);
            const thrown = user(h.section);
            const second = user(h.section);
            const third = user(h.section);
            shakeHands(h);

            // Only the first was attempted. It is terminated as sent; the two after it are not.
            expect(h.log).toContain(`close ${g1} send-failed`);
            expect(h.outcomes.get(thrown)).toEqual({
                kind: "terminated",
                sent: true,
                reason: "disconnected",
            });
            expect(h.outcomes.has(second)).toBe(false);
            expect(h.outcomes.has(third)).toBe(false);
            expect(h.section.state().phase).toBe("connecting");
            expect(sentOn(h, g1)).toEqual([]);

            // The next socket sends them, once each and in order, and never the one that threw.
            const g2 = ready(h);
            expect(sentOn(h, g2)).toEqual([second, third]);
            expect(h.sent.filter((write) => write.id === thrown)).toHaveLength(0);
        }),
    );

    test(
        "a call registered while a failed socket is ending is not sent to it",
        inConnection(<Owner>(connection: Connection<Owner>) => {
            // Two ways in: from inside `send`, before it throws, and from inside the `close-socket`
            // the connection answers the failure with.
            const late: Array<CallId<Owner>> = [];
            let threw = false;
            const h = harness(connection, {
                onSend: (write, inner) => {
                    if (frameOf(write).method === "query" && !threw) {
                        threw = true;
                        late.push(user(inner));
                        throw new Error("socket gone");
                    }
                    return undefined;
                },
                onClose: (inner) => {
                    late.push(user(inner));
                },
            });
            const g1 = ready(h);
            const first = user(h.section);
            expect(late).toHaveLength(2);
            expect(h.outcomes.get(first)?.kind).toBe("terminated");
            for (const id of late) expect(h.outcomes.has(id)).toBe(false);
            expect(sentOn(h, g1)).toEqual([]);
            const g2 = ready(h);
            expect(sentOn(h, g2)).toEqual(late);
        }),
    );

    test(
        "the socket's own close event after a send threw is ignored, and settles nothing twice",
        inConnection(<Owner>(connection: Connection<Owner>) => {
            const h = harness(connection, {
                onSend: (write) => {
                    if (frameOf(write).method === "query") throw new Error("socket gone");
                    return undefined;
                },
            });
            const g1 = ready(h);
            const id = user(h.section);
            expect(h.outcomes.get(id)?.kind).toBe("terminated");
            const settles = h.log.filter((line) => line.startsWith("settle")).length;
            h.section.input({ kind: "socket-closed", generation: g1 });
            expect(h.ignored).toEqual(["socket-closed: phase"]);
            expect(h.log.filter((line) => line.startsWith("settle")).length).toBe(settles);
        }),
    );

    test(
        "a request the wire cannot carry is never handed over: the call fails as not sent",
        inConnection((connection) => {
            const h = harness(connection);
            const g = ready(h);
            const id = user(h.section, { method: "query", params: [Symbol("no")] });
            expect(h.refused).toEqual([[id, "unencodable"]]);
            expect(h.outcomes.has(id)).toBe(false);
            // It was withdrawn while waiting: a withdrawal now finds nothing.
            expect(h.section.cancel(id)).toEqual({ was: "settled" });
            // The socket is still ready, and the next call is taken in its turn.
            const next = user(h.section);
            expect(h.section.state().phase).toBe("ready");
            expect(sentOn(h, g)).toEqual([next]);
        }),
    );

    test(
        "a write the sink withholds is never reported written: the call fails as not sent",
        inConnection((connection) => {
            const h = harness(connection, {
                onSend: (write) =>
                    frameOf(write).method === "query"
                        ? { kind: "withheld", reason: "rechecked" }
                        : undefined,
            });
            ready(h);
            const id = user(h.section);
            expect(h.refused).toEqual([[id, "withheld"]]);
            expect(h.outcomes.has(id)).toBe(false);
            expect(h.section.cancel(id)).toEqual({ was: "settled" });
            expect(h.section.state().phase).toBe("ready");
        }),
    );

    test(
        "a write whose socket has gone ends that socket, and its call waits for the next",
        inConnection((connection) => {
            let gone = true;
            const h = harness(connection, {
                onSend: (write) => {
                    if (frameOf(write).method === "query" && gone) {
                        gone = false;
                        return { kind: "no-socket" };
                    }
                    return undefined;
                },
            });
            ready(h);
            const id = user(h.section);
            expect(h.section.state().phase).toBe("connecting");
            expect(h.outcomes.has(id)).toBe(false);
            const g2 = ready(h);
            expect(sentOn(h, g2)).toEqual([id]);
        }),
    );

    test(
        "shutdown settles every call in the same turn",
        inConnection((connection) => {
            const h = harness(connection);
            h.section.input(opened());
            const waiting = user(h.section);
            h.section.input({ kind: "shutdown", reason: "closed" });
            expect(h.outcomes.get(waiting)).toEqual({
                kind: "unavailable",
                sent: false,
                reason: "closed",
            });
            expect(h.section.state().phase).toBe("closed");
        }),
    );
});

/**
 * The property of the connection as one whole: random sequences of opens on each format of the
 * wire, handshakes with sign-in and restore calls that pass, fail or leave their evidence out,
 * sends that return or throw, replies, stream frames, live notifications, live readers that
 * subscribe, pull and leave, ticks of the clock, cancels, closes from the open socket and from
 * older ones, and shutdowns.
 *
 * Across all of them: no call is written twice, and its bytes name it; every call the driver made
 * ends once, by a settle, an `unwritable` or a cancel, and what it is told about delivery is what
 * happened; the machine's own pings and cancels never reach the driver; a chunk comes only for a
 * call sent as a stream that has not ended; a socket is closed only while it is the open one; a
 * wake is asked for only while a socket is open; the handshake finishes only on the evidence of
 * every call it registered; a live reader is woken only while it exists, once until it pulls, and
 * pulls only notifications sent for its id on its own socket, in order and none twice; and once
 * the connection is shut down, every reader still there pulls its end, after which no socket
 * holds anything for it.
 */
import { expect } from "bun:test";
import {
    bufferPolicy,
    type CallId,
    type Connection,
    type ConnectionCommand,
    type ConnectionInput,
    type ConnectionOptions,
    type Generation,
    type HandshakeDone,
    type Instant,
    instantOf,
    type LiveQueryId,
    type Overflow,
    type Passed,
    type Request,
    type WireFormat,
    wireFormats,
} from "@surrealdb/connection";
import * as Sqon from "@surrealdb/sqon";
import fc from "fast-check";

const cbor = new Sqon.CborCodec({});
const cbor2 = new Sqon.CborCodec({ version: 2 });
const shaped = new Sqon.ShapedCodec({});

/** The codec the server writes in, and the driver's bytes are read in, for a socket's format. */
const codecOf = (format: WireFormat | undefined): Sqon.ValueCodec<Uint8Array> =>
    format === "shaped" ? shaped : format === "cbor.2" ? cbor2 : cbor;

/** The live queries the server notifies about. */
const liveIds = [
    new Sqon.Uuid("018f0b50-6a2d-7000-8000-00000000000a"),
    new Sqon.Uuid("018f0b50-6a2d-7000-8000-00000000000b"),
    new Sqon.Uuid("018f0b50-6a2d-7000-8000-00000000000c"),
] as const;

const instant = (milliseconds: number): Instant => {
    const made = instantOf(milliseconds);
    if (made === undefined) throw new Error("not an instant");
    return made;
};

type Action =
    | { readonly do: "register"; readonly stream: boolean; readonly bad: boolean }
    | { readonly do: "open"; readonly protocol: WireFormat }
    | {
          readonly do: "handshake";
          readonly authenticate: boolean;
          readonly restores: number;
          /** One call of the handshake is answered with an error, at this index. */
          readonly fail: number | undefined;
          /** The driver leaves out one piece of evidence. */
          readonly omit: boolean;
      }
    | { readonly do: "send"; readonly threw: boolean }
    | { readonly do: "reply"; readonly pick: number; readonly ok: boolean }
    | {
          readonly do: "stream";
          readonly pick: number;
          readonly frame: "begin" | "rows" | "finished" | "end" | "error" | "junk";
      }
    | { readonly do: "cancel"; readonly pick: number }
    | { readonly do: "tick"; readonly by: number }
    | { readonly do: "close"; readonly stale: boolean }
    | { readonly do: "shutdown" }
    | { readonly do: "notify"; readonly pick: number; readonly killed: boolean }
    | {
          readonly do: "subscribe";
          readonly pick: number;
          readonly capacity: number;
          readonly overflow: Overflow;
      }
    | { readonly do: "pull"; readonly pick: number }
    | { readonly do: "leave"; readonly pick: number };

const action: fc.Arbitrary<Action> = fc.oneof(
    {
        weight: 5,
        arbitrary: fc.record({
            do: fc.constant("register" as const),
            stream: fc.boolean(),
            bad: fc.oneof({ weight: 9, arbitrary: fc.constant(false) }, fc.constant(true)),
        }),
    },
    {
        weight: 2,
        arbitrary: fc.record({
            do: fc.constant("open" as const),
            protocol: fc.constantFrom(...wireFormats),
        }),
    },
    {
        weight: 3,
        arbitrary: fc.record({
            do: fc.constant("handshake" as const),
            authenticate: fc.boolean(),
            restores: fc.nat(2),
            fail: fc.oneof(
                { weight: 6, arbitrary: fc.constant(undefined) },
                { weight: 1, arbitrary: fc.nat(3) },
            ),
            omit: fc.oneof({ weight: 6, arbitrary: fc.constant(false) }, fc.constant(true)),
        }),
    },
    {
        weight: 8,
        arbitrary: fc.record({
            do: fc.constant("send" as const),
            threw: fc.oneof({ weight: 9, arbitrary: fc.constant(false) }, fc.constant(true)),
        }),
    },
    {
        weight: 5,
        arbitrary: fc.record({
            do: fc.constant("reply" as const),
            pick: fc.nat(),
            ok: fc.boolean(),
        }),
    },
    {
        weight: 6,
        arbitrary: fc.record({
            do: fc.constant("stream" as const),
            pick: fc.nat(),
            frame: fc.oneof(
                { weight: 6, arbitrary: fc.constantFrom("begin" as const, "rows" as const) },
                {
                    weight: 1,
                    arbitrary: fc.constantFrom(
                        "finished" as const,
                        "end" as const,
                        "error" as const,
                        "junk" as const,
                    ),
                },
            ),
        }),
    },
    { weight: 2, arbitrary: fc.record({ do: fc.constant("cancel" as const), pick: fc.nat() }) },
    {
        weight: 3,
        arbitrary: fc.record({ do: fc.constant("tick" as const), by: fc.nat(25_000) }),
    },
    { weight: 2, arbitrary: fc.record({ do: fc.constant("close" as const), stale: fc.boolean() }) },
    { weight: 1, arbitrary: fc.constant({ do: "shutdown" as const }) },
    {
        weight: 5,
        arbitrary: fc.record({
            do: fc.constant("notify" as const),
            pick: fc.nat(),
            killed: fc.oneof({ weight: 12, arbitrary: fc.constant(false) }, fc.constant(true)),
        }),
    },
    {
        weight: 2,
        arbitrary: fc.record({
            do: fc.constant("subscribe" as const),
            pick: fc.nat(),
            capacity: fc.integer({ min: 1, max: 4 }),
            overflow: fc.constantFrom("fail" as const, "sliding" as const, "dropping" as const),
        }),
    },
    { weight: 3, arbitrary: fc.record({ do: fc.constant("pull" as const), pick: fc.nat() }) },
    { weight: 1, arbitrary: fc.record({ do: fc.constant("leave" as const), pick: fc.nat() }) },
);

/** How a connection is made: `withConnection`, or the same function of a changed copy. */
export type WithConnection = <A>(
    options: ConnectionOptions,
    use: <Owner>(connection: Connection<Owner>) => A,
) => A;

/** How often each path was taken across every run, so the property shows it reaches them. */
export const reached = {
    ready: 0,
    chunk: 0,
    streamSettled: 0,
    fallback: 0,
    unwritable: 0,
    ping: 0,
    cancelWritten: 0,
    heartbeatClose: 0,
    sendThrew: 0,
    restored: 0,
    evidenceRefused: 0,
    restoreRefused: 0,
    liveEvents: 0,
    liveEnded: 0,
    leftAfterEnd: 0,
    shaped: 0,
    cbor2: 0,
};

/** A live reader the driver subscribed, on one socket. */
interface Reader<Owner> {
    readonly generation: Generation<Owner>;
    readonly id: LiveQueryId;
    /** `live-ready` came and the reader has not pulled since. */
    woken: boolean;
    /** The number of the last notification it pulled. */
    last: number;
}

interface Seen {
    readonly internal: boolean;
    writes: number;
    streamed: boolean;
    ends: number;
    toldSent: boolean | undefined;
}

const run = <Owner>(connection: Connection<Owner>, actions: ReadonlyArray<Action>): void => {
    const seen = new Map<CallId<Owner>, Seen>();
    const ids: Array<CallId<Owner>> = [];
    /** Every id whose bytes were handed to a socket, the machine's own included. */
    const everWritten = new Set<string>();
    const generations: Array<Generation<Owner>> = [];
    let now = 0;
    /** The readers that are there, by socket and id. */
    const readers = new Map<string, Reader<Owner>>();
    const readerKey = (generation: Generation<Owner>, id: LiveQueryId) => `${generation}/${id}`;
    /** The numbers of the notifications sent on each socket, for each id. */
    const notified = new Map<string, Set<number>>();
    let sequence = 0;
    const codec = () => codecOf(connection.format);

    const seenOf = (id: CallId<Owner>): Seen => {
        const call = seen.get(id);
        if (call === undefined) throw new Error("a call the driver never made reached it");
        return call;
    };
    const open = (): Generation<Owner> | undefined => {
        const state = connection.state;
        return state.phase === "handshaking" || state.phase === "ready"
            ? state.generation
            : undefined;
    };
    const end = (id: CallId<Owner>, wasSent: boolean): void => {
        const call = seenOf(id);
        call.ends += 1;
        call.toldSent = wasSent;
    };

    const apply = (
        before: Generation<Owner> | undefined,
        commands: ReadonlyArray<ConnectionCommand<Owner>>,
    ) => {
        for (const command of commands) {
            switch (command.kind) {
                case "settle":
                    if (seenOf(command.id).streamed) reached.streamSettled += 1;
                    end(command.id, command.outcome.sent);
                    if (command.origin === "user" && command.outcome.kind === "unavailable")
                        expect(command.outcome.reason).not.toBe("disconnected");
                    break;
                case "chunk": {
                    const call = seenOf(command.id);
                    expect(call.streamed).toBe(true);
                    expect(call.ends).toBe(0);
                    reached.chunk += 1;
                    break;
                }
                case "close-socket":
                    // Only the socket that was open is closed.
                    expect<Generation<Owner> | undefined>(command.generation).toBe(before);
                    if (command.reason === "pong-timeout" || command.reason === "ping-failed")
                        reached.heartbeatClose += 1;
                    if (command.reason === "send-failed") reached.sendThrew += 1;
                    break;
                case "wake-at":
                    expect(open()).toBeDefined();
                    break;
                case "fallback":
                    expect(seenOf(command.id).streamed).toBe(true);
                    reached.fallback += 1;
                    break;
                case "live-ready": {
                    // Only a reader that is there is woken, and once until it pulls.
                    const reader = readers.get(readerKey(command.generation, command.id));
                    expect(reader).toBeDefined();
                    if (reader === undefined) break;
                    expect(reader.woken).toBe(false);
                    reader.woken = true;
                    break;
                }
                case "frame-fault":
                    break;
            }
        }
    };

    const step = (input: ConnectionInput<Owner>) => {
        const before = open();
        const state = connection.state;
        const result = connection.step(input);
        if (result.accepted) apply(before, result.commands);
        else expect(connection.state).toEqual(state);
        // A socket the machine closes is gone in the same step: its calls were ended with it.
        if (result.accepted)
            for (const command of result.commands)
                if (command.kind === "close-socket") expect(open()).not.toBe(command.generation);
        const after = open();
        if (after !== undefined && !generations.includes(after)) generations.push(after);
        return result;
    };

    const register = (request: Request, stream: boolean) => {
        const made = connection.register(
            "user",
            request,
            stream ? { stream: { requested: false, inTransaction: false, configured: true } } : {},
        );
        if (!made.accepted) {
            expect(connection.state.phase).toBe("closed");
            return;
        }
        expect(seen.has(made.id)).toBe(false);
        seen.set(made.id, {
            internal: false,
            writes: 0,
            streamed: false,
            ends: 0,
            toldSent: undefined,
        });
        ids.push(made.id);
    };

    /** Sends what is due, once; an own call is answered at once so that the socket stays alive. */
    const send = (threw: boolean): void => {
        const next = connection.next();
        if (next === undefined) return;
        // This connection does not resend, so no call it gives back was held to be sent again.
        expect(next.kind).not.toBe("abandoned");
        if (next.kind === "abandoned") return;
        if (next.kind === "unwritable") {
            expect(next.sent).toBe(false);
            reached.unwritable += 1;
            end(next.id, false);
            return;
        }
        expect(connection.next()).toBe(next);
        const frame = codec().decode<Readonly<Record<string, unknown>>>(next.bytes);
        expect(frame.id).toBe(String(next.id));
        // Nothing is written twice, the machine's own calls included.
        expect(everWritten.has(String(next.id))).toBe(false);
        expect<Generation<Owner> | undefined>(next.generation).toBe(open());
        const result = step({ kind: "send-attempted", write: next, threw, at: instant(now) });
        expect(result.accepted).toBe(true);
        everWritten.add(String(next.id));
        const call = seen.get(next.id);
        if (call === undefined) {
            // One of the machine's own: answer it, as a live server would.
            expect(frame.method === "ping" || frame.method === "query_cancel").toBe(true);
            if (frame.method === "ping") reached.ping += 1;
            const generation = open();
            if (generation !== undefined && !threw)
                step({
                    kind: "frame",
                    generation,
                    data: codec().encode({ id: frame.id, result: null }),
                    at: instant(now),
                });
            return;
        }
        expect(call.writes).toBe(0);
        call.writes += 1;
        call.streamed = next.streamed;
    };

    /** Registers one call of the handshake, as the driver would. */
    const internal = (
        generation: Generation<Owner>,
        method: string,
        step: "version" | "authenticate" | "restore",
    ): CallId<Owner> | undefined => {
        const made = connection.register("internal", { method }, generation, step);
        if (!made.accepted) return undefined;
        seen.set(made.id, {
            internal: true,
            writes: 0,
            streamed: false,
            ends: 0,
            toldSent: undefined,
        });
        ids.push(made.id);
        return made.id;
    };

    /**
     * The handshake of the open socket: the version, a sign-in or none, and the restore calls,
     * each answered, one of them with an error when the action says so. The evidence is given
     * back, with one piece left out when the action says so. It finishes only when every piece
     * is there.
     */
    const handshake = (next: Extract<Action, { readonly do: "handshake" }>): void => {
        const generation = open();
        if (generation === undefined || connection.state.phase !== "handshaking") return;
        const calls: Array<{ readonly id: CallId<Owner>; readonly result: unknown }> = [];
        const version = internal(generation, "version", "version");
        if (version === undefined) return;
        calls.push({ id: version, result: "surrealdb-3.3.4" });
        if (next.authenticate) {
            const id = internal(generation, "authenticate", "authenticate");
            if (id !== undefined) calls.push({ id, result: null });
        }
        for (let at = 0; at < next.restores; at++) {
            const id = internal(generation, "use", "restore");
            if (id !== undefined) calls.push({ id, result: null });
        }
        // Send until each is written; the machine's own calls may go first.
        const unwritten = () => calls.some((call) => seenOf(call.id).writes === 0);
        for (let tries = 0; tries < calls.length + 4 && unwritten(); tries++) send(false);
        if (unwritten() || open() !== generation) return;
        const passed: Array<Passed<Owner>> = [];
        for (const [at, call] of calls.entries()) {
            const answer = step({
                kind: "frame",
                generation,
                data: codec().encode(
                    at === next.fail
                        ? { id: String(call.id), error: { code: -32000, message: "no" } }
                        : { id: String(call.id), result: call.result },
                ),
                at: instant(now),
            });
            if (!answer.accepted) return;
            for (const command of answer.commands)
                if (command.kind === "settle" && command.id === call.id) {
                    // Evidence comes only with a result.
                    expect(command.passed !== undefined).toBe(command.outcome.kind === "result");
                    if (command.passed !== undefined) passed.push(command.passed);
                }
        }
        const versions = passed.flatMap((each) => (each.step === "version" ? [each] : []));
        const signedIn = passed.flatMap((each) => (each.step === "authenticate" ? [each] : []));
        const restored = passed.flatMap((each) => (each.step === "restore" ? [each] : []));
        const restores = calls.length - 1 - (next.authenticate ? 1 : 0);
        /** Restore calls the server refused: answered, so they do not hold the handshake (N02). */
        const firstRestore = next.authenticate ? 2 : 1;
        const refusedRestores =
            next.fail !== undefined && next.fail >= firstRestore && next.fail < calls.length
                ? 1
                : 0;
        /** The driver gives up on a socket whose handshake did not finish, as a transport does. */
        const giveUp = () => {
            if (open() === generation) step({ kind: "socket-closed", generation });
        };
        const first = versions[0];
        if (first === undefined) {
            giveUp();
            return;
        }
        // Left out: a restore is dropped, or, when there is none, a sign-in that passed is given
        // as no sign-in.
        const dropRestore = next.omit && restored.length > 0;
        const done: HandshakeDone<Owner> = {
            kind: "handshake-done",
            generation,
            version: first,
            authentication: next.omit ? "unauthenticated" : (signedIn[0] ?? "unauthenticated"),
            restored: dropRestore ? restored.slice(1) : restored,
        };
        const result = step(done);
        // Every restore call registered on the socket must be there, passed, but one the server
        // refused. That the session is unauthenticated is the driver's word, so a sign-in left
        // out does not stop it.
        if (restored.length < restores - refusedRestores || dropRestore) {
            expect(result).toEqual({ accepted: false, ignored: "evidence" });
            reached.evidenceRefused += 1;
            giveUp();
            return;
        }
        expect(result.accepted).toBe(true);
        reached.ready += 1;
        if (restores > 0) reached.restored += 1;
        if (refusedRestores > 0) reached.restoreRefused += 1;
    };

    const pick = <A>(from: ReadonlyArray<A>, index: number): A | undefined =>
        from.length === 0 ? undefined : from[index % from.length];

    /** One pull of a reader: its events are its own, of its socket, in order, none twice. */
    const pull = (reader: Reader<Owner>): void => {
        const key = readerKey(reader.generation, reader.id);
        const pulled = connection.pull(reader.generation, reader.id);
        reader.woken = false;
        switch (pulled.kind) {
            case "events":
                for (const event of pulled.events) {
                    expect(event.queryId).toBe(reader.id);
                    const value = event.value;
                    const number =
                        typeof value === "object" && value !== null && "sequence" in value
                            ? value.sequence
                            : undefined;
                    if (typeof number !== "number") throw new Error("not a notification sent");
                    expect(notified.get(key)?.has(number)).toBe(true);
                    expect(number).toBeGreaterThan(reader.last);
                    reader.last = number;
                    reached.liveEvents += 1;
                }
                break;
            case "end":
                readers.delete(key);
                reached.liveEnded += 1;
                expect(connection.pull(reader.generation, reader.id)).toEqual({ kind: "unknown" });
                break;
            case "empty":
                // An open socket's reader may have nothing yet; an ended one always has its end.
                expect(open()).toBe(reader.generation);
                break;
            case "unknown":
                throw new Error("a reader that is there is unknown");
        }
    };

    for (const next of actions) {
        switch (next.do) {
            case "register":
                register(
                    { method: "query", params: next.bad ? [Symbol("unsendable")] : ["RETURN 1"] },
                    next.stream,
                );
                break;
            case "open":
                if (
                    step({ kind: "socket-opened", protocol: next.protocol, at: instant(now) })
                        .accepted
                ) {
                    expect(connection.format).toBe(next.protocol);
                    if (next.protocol === "shaped") reached.shaped += 1;
                    if (next.protocol === "cbor.2") reached.cbor2 += 1;
                }
                break;
            case "handshake":
                handshake(next);
                break;
            case "send":
                send(next.threw);
                break;
            case "reply": {
                const id = pick(ids, next.pick);
                const generation = open();
                if (id === undefined || generation === undefined) break;
                step({
                    kind: "frame",
                    generation,
                    data: codec().encode(
                        next.ok
                            ? { id: String(id), result: 1 }
                            : { id: String(id), error: { code: -32000, message: "no" } },
                    ),
                    at: instant(now),
                });
                break;
            }
            case "stream": {
                // A frame for a call sent as a stream, or, when there is none, for any call.
                const streams = ids.filter((each) => seenOf(each).streamed);
                const id = pick(streams.length > 0 ? streams : ids, next.pick);
                const generation = open();
                if (id === undefined || generation === undefined) break;
                const result =
                    next.frame === "begin"
                        ? { stream: "begin" }
                        : next.frame === "rows"
                          ? { stream: "rows", index: 0, values: [1] }
                          : next.frame === "finished"
                            ? { stream: "finished", index: 0 }
                            : next.frame === "end"
                              ? { stream: "end" }
                              : next.frame === "junk"
                                ? 7
                                : undefined;
                const call = seenOf(id);
                const running = call.streamed && call.ends === 0;
                step({
                    kind: "frame",
                    generation,
                    data: codec().encode(
                        result === undefined
                            ? {
                                  id: String(id),
                                  error: { code: -32601, message: "Method not found" },
                              }
                            : { id: String(id), result },
                    ),
                    at: instant(now),
                });
                // The last frame of a stream ends its call, in the same step.
                if (
                    running &&
                    next.frame !== "begin" &&
                    next.frame !== "rows" &&
                    next.frame !== "finished"
                )
                    expect(call.ends).toBe(1);
                break;
            }
            case "cancel": {
                const id = pick(ids, next.pick);
                if (id === undefined) break;
                const call = seenOf(id);
                const answer = connection.cancel(id);
                if (call.ends > 0) expect(answer).toEqual({ was: "settled" });
                else if (call.writes === 1) {
                    expect(answer.was).toBe("written");
                    reached.cancelWritten += 1;
                } else expect(answer).toEqual({ was: "waiting", sent: false });
                if (answer.was !== "settled") end(id, answer.sent);
                break;
            }
            case "tick":
                now += next.by;
                step({ kind: "tick", at: instant(now) });
                break;
            case "close": {
                const generation = next.stale ? generations[0] : open();
                if (generation === undefined) break;
                const live = open() === generation;
                const result = step({ kind: "socket-closed", generation });
                // A close from an older socket is not accepted.
                expect(result.accepted).toBe(live);
                break;
            }
            case "shutdown":
                step({ kind: "shutdown", reason: "closed" });
                break;
            case "notify": {
                const generation = open();
                const queryId = pick(liveIds, next.pick);
                if (generation === undefined || queryId === undefined) break;
                sequence += 1;
                const key = readerKey(generation, liveIdOf(queryId));
                if (!next.killed) {
                    const sent = notified.get(key) ?? new Set<number>();
                    sent.add(sequence);
                    notified.set(key, sent);
                }
                step({
                    kind: "frame",
                    generation,
                    data: codec().encode({
                        result: next.killed
                            ? { id: queryId, action: "KILLED" }
                            : {
                                  id: queryId,
                                  action: "CREATE",
                                  record: new Sqon.RecordId("person", sequence),
                                  result: { sequence },
                              },
                    }),
                    at: instant(now),
                });
                break;
            }
            case "subscribe": {
                const generation = open();
                const queryId = pick(liveIds, next.pick);
                const policy = bufferPolicy(next.capacity, next.overflow);
                if (generation === undefined || queryId === undefined || policy === undefined)
                    break;
                const id = liveIdOf(queryId);
                const key = readerKey(generation, id);
                const result = connection.step({ kind: "live-subscribe", generation, id, policy });
                // A reader is subscribed once, on the open socket.
                expect(result.accepted).toBe(!readers.has(key));
                if (!result.accepted) break;
                readers.set(key, { generation, id, woken: false, last: 0 });
                apply(generation, result.commands);
                break;
            }
            case "pull": {
                const reader = pick([...readers.values()], next.pick);
                if (reader !== undefined) pull(reader);
                break;
            }
            case "leave": {
                const reader = pick([...readers.values()], next.pick);
                if (reader === undefined) break;
                const ended = open() !== reader.generation;
                const result = connection.step({
                    kind: "live-leave",
                    generation: reader.generation,
                    id: reader.id,
                });
                // A reader that is there may leave, its socket open or not, until the
                // connection is closed.
                expect(result.accepted).toBe(connection.state.phase !== "closed");
                if (!result.accepted) break;
                if (ended) reached.leftAfterEnd += 1;
                readers.delete(readerKey(reader.generation, reader.id));
                expect(connection.pull(reader.generation, reader.id)).toEqual({ kind: "unknown" });
                break;
            }
        }
        for (const call of seen.values()) {
            expect(call.writes).toBeLessThanOrEqual(1);
            expect(call.ends).toBeLessThanOrEqual(1);
        }
    }

    step({ kind: "shutdown", reason: "closed" });
    expect(connection.state.phase).toBe("closed");
    expect(connection.next()).toBeUndefined();
    // Every reader still there pulls its end, and then nothing is held for it.
    for (const reader of [...readers.values()]) {
        for (
            let pulls = 0;
            pulls < 4 && readers.has(readerKey(reader.generation, reader.id));
            pulls++
        )
            pull(reader);
        expect(readers.has(readerKey(reader.generation, reader.id))).toBe(false);
    }
    for (const generation of generations)
        for (const queryId of liveIds)
            expect(connection.pull(generation, liveIdOf(queryId))).toEqual({ kind: "unknown" });
    for (const call of seen.values()) {
        expect(call.ends).toBe(1);
        // What the call was told about delivery is what happened.
        expect(call.toldSent).toBe(call.writes === 1);
    }
};

/** The property, for connections made by `withConnection`. */
export const wholeProperty = (withConnection: WithConnection) =>
    fc.property(fc.array(action, { maxLength: 120, size: "max" }), (actions) =>
        withConnection({ codecs: { cbor, cbor2, shaped }, values: Sqon }, (connection) =>
            run(connection, actions),
        ),
    );

/** The id of a live query as the client knows it: the text of the server's UUID. */
const liveIdOf = (id: Sqon.Uuid): LiveQueryId => {
    // type assertion: the id of a live query as the server makes it, for the test's readers
    const made = id.toString() as LiveQueryId;
    return made;
};

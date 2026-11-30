/**
 * The connection as one synchronous whole (`packages/connection/src/connection.ts`): one `step`
 * frames, reads, routes streams and live notifications, and keeps the heartbeat. What a type
 * proves is in `typecheck/machine/whole.ts`; this is what it cannot: what the bytes say, and
 * where each message goes.
 */
import { describe, expect, test } from "bun:test";
import {
    bufferPolicy,
    type Connection,
    type ConnectionCommand,
    type ConnectionOptions,
    type ConnectionStep,
    type Generation,
    heartbeatConfig,
    type Instant,
    instantOf,
    type LiveQueryId,
    type Request,
    type Write,
    withConnection,
} from "@surrealdb/connection";
import * as Sqon from "@surrealdb/sqon";

const cbor = new Sqon.CborCodec({});

/** An instant, from a number known to be finite. */
export const at = (milliseconds: number): Instant => {
    const instant = instantOf(milliseconds);
    if (instant === undefined) throw new Error("not an instant");
    return instant;
};

export const optionsWith = (interval = 30_000, timeout = 10_000): ConnectionOptions => {
    const heartbeat = heartbeatConfig(interval, timeout);
    if (heartbeat === undefined) throw new Error("not a heartbeat");
    return { codecs: { cbor }, values: Sqon, heartbeat };
};

/** A test body that runs with a new connection, whose owner only the body can name. */
const inConnection =
    (body: <Owner>(connection: Connection<Owner>) => void, options = optionsWith()) =>
    (): void =>
        withConnection(options, body);

/** What the server sends, in the socket's codec. */
const server = (message: unknown): Uint8Array => cbor.encode(message);

/** What the driver sent, as the server reads it. */
const sent = <Owner>(write: Write<Owner>): Readonly<Record<string, unknown>> =>
    cbor.decode<Readonly<Record<string, unknown>>>(write.bytes);

const commandsOf = <Owner>(
    step: ConnectionStep<Owner>,
): ReadonlyArray<ConnectionCommand<Owner>> => {
    if (!step.accepted) throw new Error(`ignored: ${step.ignored}`);
    return step.commands;
};

/** Takes the next write, which must be one, and reports it sent at `now`. */
const sendNext = <Owner>(
    connection: Connection<Owner>,
    now: Instant,
): { readonly write: Write<Owner>; readonly commands: ReadonlyArray<ConnectionCommand<Owner>> } => {
    const write = connection.next();
    if (write?.kind !== "write") throw new Error("nothing to write");
    return {
        write,
        commands: commandsOf(
            connection.step({ kind: "send-attempted", write, threw: false, at: now }),
        ),
    };
};

const generationOf = <Owner>(connection: Connection<Owner>): Generation<Owner> => {
    const state = connection.state;
    if (state.phase !== "handshaking" && state.phase !== "ready") throw new Error("no socket");
    return state.generation;
};

/**
 * Opens a socket and runs the handshake through frames: the version call answered with
 * `version`, and the session unauthenticated.
 */
const connect = <Owner>(
    connection: Connection<Owner>,
    version = "surrealdb-3.3.4",
): Generation<Owner> => {
    commandsOf(connection.step({ kind: "socket-opened", protocol: "cbor", at: at(0) }));
    return finishHandshake(connection, version);
};

const query: Request = { method: "query", params: ["SELECT * FROM person"] };

describe("frames: the connection writes bytes and reads bytes", () => {
    test(
        "a call is framed under its id, and the reply that names it settles it",
        inConnection((connection) => {
            const generation = connect(connection);
            const made = connection.register("user", query);
            if (!made.accepted) throw new Error("refused");
            const { write } = sendNext(connection, at(1));
            expect(sent(write)).toEqual({
                id: String(made.id),
                method: "query",
                params: query.params,
            });
            expect(write.generation).toBe(generation);
            expect(write.streamed).toBe(false);
            const settle = commandsOf(
                connection.step({
                    kind: "frame",
                    generation,
                    data: server({ id: String(made.id), result: [1] }),
                    at: at(2),
                }),
            );
            expect(settle).toHaveLength(1);
            expect(settle[0]).toMatchObject({
                kind: "settle",
                id: made.id,
                origin: "user",
                outcome: { kind: "result", sent: true, value: [1] },
            });
        }),
    );

    test(
        "a server error is read by kind, and a reply nobody holds is ignored",
        inConnection((connection) => {
            const generation = connect(connection);
            const made = connection.register("user", query);
            if (!made.accepted) throw new Error("refused");
            sendNext(connection, at(1));
            const error = { code: -32000, message: "There was a problem", kind: "Internal" };
            const settle = commandsOf(
                connection.step({
                    kind: "frame",
                    generation,
                    data: server({ id: String(made.id), error }),
                    at: at(2),
                }),
            )[0];
            if (settle?.kind !== "settle" || settle.outcome.kind !== "server-error") {
                throw new Error("not a server error");
            }
            expect(settle.outcome.error.source).toBe("server");
            expect(
                connection.step({
                    kind: "frame",
                    generation,
                    data: server({ id: String(made.id), result: 1 }),
                    at: at(3),
                }),
            ).toEqual({ accepted: false, ignored: "unknown-call" });
        }),
    );

    test(
        "send-boundary: a request that cannot be encoded is withdrawn, not sent, and never offered",
        inConnection((connection) => {
            connect(connection);
            const bad = connection.register("user", { method: "query", params: [Symbol("x")] });
            const good = connection.register("user", query);
            if (!bad.accepted || !good.accepted) throw new Error("refused");
            const first = connection.next();
            expect(first).toMatchObject({ kind: "unwritable", id: bad.id, sent: false });
            expect(String(first?.kind === "unwritable" ? first.cause : "")).toContain("symbol");
            // Withdrawn: the machine holds it no longer, and the next call is offered.
            expect(connection.cancel(bad.id)).toEqual({ was: "settled" });
            expect(connection.next()).toMatchObject({ kind: "write", id: good.id });
        }),
    );

    test(
        "a write is the same until it is used, and one of another connection is ignored",
        inConnection((connection) => {
            connect(connection);
            connection.register("user", query);
            const write = connection.next();
            expect(connection.next()).toBe(write);
            if (write?.kind !== "write") throw new Error("nothing to write");
            withConnection(optionsWith(), (other) => {
                connect(other);
                other.register("user", query);
                const theirs = other.next();
                if (theirs?.kind !== "write") throw new Error("nothing to write");
                const erased: unknown = theirs;
                // type assertion: a write of another connection, its owner erased, as JavaScript
                // could pass it. The connection compares it by reference.
                const foreign = erased as typeof write;
                expect(
                    connection.step({
                        kind: "send-attempted",
                        write: foreign,
                        threw: false,
                        at: at(1),
                    }),
                ).toEqual({ accepted: false, ignored: "ticket" });
            });
            // A copy of the write is not the write.
            expect(
                connection.step({
                    kind: "send-attempted",
                    write: Object.assign({}, write),
                    threw: false,
                    at: at(1),
                }),
            ).toEqual({ accepted: false, ignored: "ticket" });
            expect(
                connection.step({ kind: "send-attempted", write, threw: false, at: at(1) })
                    .accepted,
            ).toBe(true);
            expect(
                connection.step({ kind: "send-attempted", write, threw: false, at: at(1) }),
            ).toEqual({ accepted: false, ignored: "ticket" });
        }),
    );

    test(
        "an input that names an older socket is not accepted",
        inConnection((connection) => {
            const first = connect(connection);
            commandsOf(connection.step({ kind: "socket-closed", generation: first }));
            const second = connect(connection);
            expect(second).not.toBe(first);
            for (const input of [
                { kind: "socket-closed", generation: first },
                {
                    kind: "frame",
                    generation: first,
                    data: server({ id: "1", result: 1 }),
                    at: at(1),
                },
                { kind: "alive", generation: first, at: at(1) },
            ] as const)
                expect(connection.step(input)).toEqual({ accepted: false, ignored: "generation" });
            expect(connection.state).toEqual({ phase: "ready", generation: second });
        }),
    );

    test(
        "a message that names nothing and cannot be read is a frame fault",
        inConnection((connection) => {
            const generation = connect(connection);
            const commands = commandsOf(
                connection.step({ kind: "frame", generation, data: "text", at: at(1) }),
            );
            expect(commands).toEqual([
                {
                    kind: "frame-fault",
                    generation,
                    fault: { source: "protocol", reason: "unreadable-frame", cause: "text" },
                },
            ]);
        }),
    );
});

describe("the heartbeat, driven by tick and wake-at", () => {
    test(
        "a ping is due an interval after the socket opened, is written first, and settles unseen",
        inConnection((connection) => {
            const opened = commandsOf(
                connection.step({ kind: "socket-opened", protocol: "cbor", at: at(0) }),
            );
            expect(opened).toEqual([{ kind: "wake-at", at: at(30_000) }]);
            const generation = finishHandshake(connection);
            const user = connection.register("user", query);
            if (!user.accepted) throw new Error("refused");
            // The ping is asked for at the beat, and goes before the user call that is due.
            expect(commandsOf(connection.step({ kind: "tick", at: at(30_000) }))).toEqual([
                { kind: "wake-at", at: at(40_000) },
            ]);
            const { write, commands } = sendNext(connection, at(30_000));
            expect(sent(write)).toMatchObject({ method: "ping" });
            expect(commands).toEqual([{ kind: "wake-at", at: at(40_000) }]);
            // Its answer is the machine's own: no settle reaches the driver.
            const answered = commandsOf(
                connection.step({
                    kind: "frame",
                    generation,
                    data: server({ id: sent(write).id, result: null }),
                    at: at(30_005),
                }),
            );
            expect(answered).toEqual([{ kind: "wake-at", at: at(60_000) }]);
            expect(connection.next()).toMatchObject({ kind: "write", id: user.id });
        }),
    );

    test(
        "#750 pong-timeout: a ping unanswered in time closes the socket at once and ends its calls",
        inConnection((connection) => {
            const generation = connect(connection);
            const user = connection.register("user", query);
            if (!user.accepted) throw new Error("refused");
            sendNext(connection, at(1));
            connection.step({ kind: "tick", at: at(30_000) });
            sendNext(connection, at(30_000));
            const commands = commandsOf(connection.step({ kind: "tick", at: at(40_000) }));
            expect(commands[0]).toEqual({
                kind: "close-socket",
                generation,
                reason: "pong-timeout",
            });
            expect(commands.slice(1)).toEqual([
                expect.objectContaining({
                    kind: "settle",
                    id: user.id,
                    outcome: { kind: "terminated", sent: true, reason: "disconnected" },
                }),
            ]);
            expect(connection.state).toEqual({ phase: "connecting" });
            // The driver's own report of the close comes later, and changes nothing.
            expect(connection.step({ kind: "socket-closed", generation })).toEqual({
                accepted: false,
                ignored: "phase",
            });
        }),
    );

    test(
        "ping-failed: a ping the server fails closes the socket",
        inConnection((connection) => {
            const generation = connect(connection);
            connection.step({ kind: "tick", at: at(30_000) });
            const { write } = sendNext(connection, at(30_000));
            const commands = commandsOf(
                connection.step({
                    kind: "frame",
                    generation,
                    data: server({ id: sent(write).id, error: { code: -32000, message: "no" } }),
                    at: at(30_001),
                }),
            );
            expect(commands).toEqual([{ kind: "close-socket", generation, reason: "ping-failed" }]);
            expect(connection.state.phase).toBe("connecting");
        }),
    );

    test(
        "the server's own ping proves the socket alive",
        inConnection((connection) => {
            const generation = connect(connection);
            connection.step({ kind: "tick", at: at(30_000) });
            sendNext(connection, at(30_000));
            expect(
                commandsOf(connection.step({ kind: "alive", generation, at: at(35_000) })),
            ).toEqual([{ kind: "wake-at", at: at(60_000) }]);
            expect(commandsOf(connection.step({ kind: "tick", at: at(40_000) }))).toEqual([
                { kind: "wake-at", at: at(60_000) },
            ]);
            expect(connection.state.phase).toBe("ready");
        }),
    );

    test(
        "a tick with no socket is ignored",
        inConnection((connection) => {
            expect(connection.step({ kind: "tick", at: at(1) })).toEqual({
                accepted: false,
                ignored: "phase",
            });
        }),
    );
});

describe("streamed queries, routed by the step", () => {
    const stream = { requested: true, inTransaction: false, configured: true } as const;

    test(
        "a query the server can stream is sent as query_stream, and its settle ends the stream",
        inConnection((connection) => {
            const generation = connect(connection);
            const made = connection.register("user", query, { stream });
            if (!made.accepted) throw new Error("refused");
            const { write } = sendNext(connection, at(1));
            expect(write.streamed).toBe(true);
            expect(sent(write)).toMatchObject({ method: "query_stream", params: query.params });
            const id = sent(write).id;
            const frame = (result: unknown) =>
                connection.step({
                    kind: "frame",
                    generation,
                    data: server({ id, result }),
                    at: at(2),
                });
            expect(commandsOf(frame({ stream: "begin" }))).toEqual([]);
            expect(commandsOf(frame({ stream: "rows", index: 0, values: [1, 2] }))).toEqual([
                {
                    kind: "chunk",
                    id: made.id,
                    chunk: { kind: "rows", statement: 0, batch: 0, rows: [1, 2], traces: [] },
                },
            ]);
            expect(commandsOf(frame({ stream: "finished", index: 0 }))).toHaveLength(1);
            const end = commandsOf(frame({ stream: "end", results: 1 }));
            expect(end).toEqual([
                expect.objectContaining({
                    kind: "settle",
                    id: made.id,
                    outcome: { kind: "result", sent: true, value: undefined },
                }),
            ]);
        }),
    );

    test(
        "a server before 3.3.0 is never asked to stream",
        inConnection((connection) => {
            connect(connection, "surrealdb-2.2.2");
            connection.register("user", query, { stream });
            const write = connection.next();
            expect(write?.kind === "write" && write.streamed).toBe(false);
        }),
    );

    test(
        "decision 20: a reader that leaves a written stream sends one query_cancel on its socket",
        inConnection((connection) => {
            const generation = connect(connection);
            const made = connection.register("user", query, { stream });
            if (!made.accepted) throw new Error("refused");
            const { write } = sendNext(connection, at(1));
            const id = sent(write).id;
            connection.step({
                kind: "frame",
                generation,
                data: server({ id, result: { stream: "begin" } }),
                at: at(2),
            });
            expect(connection.cancel(made.id)).toEqual({ was: "written", sent: true, generation });
            const cancel = sendNext(connection, at(3)).write;
            expect(sent(cancel)).toMatchObject({ method: "query_cancel", params: [id] });
            expect(connection.next()).toBeUndefined();
            // Frames already in flight are discarded, and the cancel's own answer is unseen.
            expect(
                commandsOf(
                    connection.step({
                        kind: "frame",
                        generation,
                        data: server({ id, result: { stream: "rows", index: 0, values: [1] } }),
                        at: at(4),
                    }),
                ),
            ).toEqual([]);
            expect(
                commandsOf(
                    connection.step({
                        kind: "frame",
                        generation,
                        data: server({ id: sent(cancel).id, result: null }),
                        at: at(5),
                    }),
                ),
            ).toEqual([]);
        }),
    );

    test(
        "a refusal to stream before any frame asks for the query again, and settles with it",
        inConnection((connection) => {
            const generation = connect(connection);
            const made = connection.register("user", query, {
                stream: { requested: false, inTransaction: false, configured: true },
            });
            if (!made.accepted) throw new Error("refused");
            const { write } = sendNext(connection, at(1));
            const commands = commandsOf(
                connection.step({
                    kind: "frame",
                    generation,
                    data: server({
                        id: sent(write).id,
                        error: { code: -32601, message: "Method not found" },
                    }),
                    at: at(2),
                }),
            );
            expect(commands.map((command) => command.kind)).toEqual(["fallback", "settle"]);
            expect(commands[1]).toMatchObject({ id: made.id, outcome: { kind: "server-error" } });
            // The socket no longer streams.
            connection.register("user", query, { stream });
            const again = connection.next();
            expect(again?.kind === "write" && again.streamed).toBe(false);
        }),
    );

    test(
        "a stream whose socket ends is terminated once",
        inConnection((connection) => {
            const generation = connect(connection);
            const made = connection.register("user", query, { stream });
            if (!made.accepted) throw new Error("refused");
            sendNext(connection, at(1));
            const commands = commandsOf(connection.step({ kind: "socket-closed", generation }));
            expect(commands).toEqual([
                expect.objectContaining({
                    kind: "settle",
                    id: made.id,
                    outcome: { kind: "terminated", sent: true, reason: "disconnected" },
                }),
            ]);
        }),
    );
});

describe("live notifications, routed by the step", () => {
    const queryId = new Sqon.Uuid("018f0b50-6a2d-7000-8000-000000000001");
    // type assertion: the id of a live query as the server makes it, for the test's reader
    const live = queryId.toString() as LiveQueryId;
    const record = new Sqon.RecordId("person", "tobie");
    const policy = bufferPolicy(16, "fail");

    test(
        "a notification before its reader is staged, then delivered; the socket's end comes last",
        inConnection((connection) => {
            if (policy === undefined) throw new Error("no policy");
            const generation = connect(connection);
            const notify = (name: string) =>
                commandsOf(
                    connection.step({
                        kind: "frame",
                        generation,
                        data: server({
                            result: { id: queryId, action: "CREATE", record, result: { name } },
                        }),
                        at: at(1),
                    }),
                );
            expect(notify("staged")).toEqual([]);
            expect(
                commandsOf(
                    connection.step({ kind: "live-subscribe", generation, id: live, policy }),
                ),
            ).toEqual([{ kind: "live-ready", generation, id: live }]);
            expect(notify("after")).toEqual([]);
            const pulled = connection.pull(generation, live);
            expect(
                pulled.kind === "events" ? pulled.events.map((event) => event.value) : [],
            ).toEqual([{ name: "staged" }, { name: "after" }]);
            expect(notify("last")).toEqual([{ kind: "live-ready", generation, id: live }]);
            expect(commandsOf(connection.step({ kind: "socket-closed", generation }))).toEqual([]);
            expect(connection.pull(generation, live).kind).toBe("events");
            expect(connection.pull(generation, live)).toEqual({
                kind: "end",
                reason: "disconnected",
                dropped: 0,
            });
            // Once its reader has its end, the socket's router is gone.
            expect(connection.pull(generation, live)).toEqual({ kind: "unknown" });
        }),
    );

    test(
        "a reader that leaves after its socket ended frees what the socket kept for it",
        inConnection((connection) => {
            if (policy === undefined) throw new Error("no policy");
            const generation = connect(connection);
            connection.step({ kind: "live-subscribe", generation, id: live, policy });
            commandsOf(connection.step({ kind: "socket-closed", generation }));
            connect(connection);
            expect(
                commandsOf(connection.step({ kind: "live-leave", generation, id: live })),
            ).toEqual([]);
            // The ended socket's router is gone with its last reader.
            expect(connection.pull(generation, live)).toEqual({ kind: "unknown" });
            expect(connection.step({ kind: "live-leave", generation, id: live })).toEqual({
                accepted: false,
                ignored: "generation",
            });
        }),
    );

    test(
        "a reader cannot subscribe on a socket that is not the open one",
        inConnection((connection) => {
            if (policy === undefined) throw new Error("no policy");
            const first = connect(connection);
            connection.step({ kind: "socket-closed", generation: first });
            connect(connection);
            expect(
                connection.step({ kind: "live-subscribe", generation: first, id: live, policy }),
            ).toEqual({ accepted: false, ignored: "generation" });
        }),
    );
});

describe("closing", () => {
    test(
        "a shutdown ends every call, closes the socket, and tells each live reader",
        inConnection((connection) => {
            const policy = bufferPolicy(4, "fail");
            if (policy === undefined) throw new Error("no policy");
            const generation = connect(connection);
            // type assertion: the id of a live query as the server makes it
            const live = "018f0b50-6a2d-7000-8000-000000000002" as LiveQueryId;
            connection.step({ kind: "live-subscribe", generation, id: live, policy });
            const written = connection.register("user", query);
            sendNext(connection, at(1));
            const waiting = connection.register("user", query);
            if (!written.accepted || !waiting.accepted) throw new Error("refused");
            const commands = commandsOf(connection.step({ kind: "shutdown", reason: "closed" }));
            expect(commands).toEqual([
                expect.objectContaining({
                    id: written.id,
                    outcome: expect.objectContaining({ kind: "terminated" }),
                }),
                expect.objectContaining({
                    id: waiting.id,
                    outcome: expect.objectContaining({ kind: "unavailable" }),
                }),
                { kind: "close-socket", generation, reason: "shutdown" },
                { kind: "live-ready", generation, id: live },
            ]);
            expect(connection.pull(generation, live)).toMatchObject({
                kind: "end",
                reason: "disconnected",
            });
            expect(connection.state).toEqual({ phase: "closed", reason: "closed" });
            expect(connection.next()).toBeUndefined();
        }),
    );
});

/** The handshake of the open socket, through frames, for a socket the test opened itself. */
function finishHandshake<Owner>(
    connection: Connection<Owner>,
    version = "surrealdb-3.3.4",
): Generation<Owner> {
    const generation = generationOf(connection);
    const made = connection.register("internal", { method: "version" }, generation, "version");
    if (!made.accepted) throw new Error("refused");
    const { write } = sendNext(connection, at(0));
    const settle = commandsOf(
        connection.step({
            kind: "frame",
            generation,
            data: server({ id: sent(write).id, result: version }),
            at: at(0),
        }),
    )[0];
    if (settle?.kind !== "settle" || settle.passed?.step !== "version")
        throw new Error("no evidence");
    commandsOf(
        connection.step({
            kind: "handshake-done",
            generation,
            version: settle.passed,
            authentication: "unauthenticated",
            restored: [],
        }),
    );
    return generation;
}

describe("the formats of the wire, through the step", () => {
    const cbor2 = new Sqon.CborCodec({ version: 2 });
    const shaped = new Sqon.ShapedCodec({});
    const every: ConnectionOptions = { ...optionsWith(), codecs: { cbor, cbor2, shaped } };
    const inEvery = (body: <Owner>(connection: Connection<Owner>) => void) =>
        inConnection(body, every);

    /** Opens a socket on `protocol` and runs the handshake, as `connect` does. */
    const connectOn = <Owner>(connection: Connection<Owner>, protocol: string) => {
        commandsOf(connection.step({ kind: "socket-opened", protocol, at: at(0) }));
        return finishHandshake(connection);
    };

    /** Sends one user call, and answers it with `result` in `codec`. */
    const answer = <Owner>(
        connection: Connection<Owner>,
        generation: Generation<Owner>,
        codec: Sqon.ValueCodec<Uint8Array>,
        request: Request,
        result: unknown,
    ) => {
        const made = connection.register("user", request);
        if (!made.accepted) throw new Error("refused");
        const { write } = sendNext(connection, at(1));
        return {
            write,
            commands: commandsOf(
                connection.step({
                    kind: "frame",
                    generation,
                    data: codec.encode({ id: String(made.id), result }),
                    at: at(2),
                }),
            ),
        };
    };

    test(
        "a socket's format is the subprotocol the server picked, and each socket picks again",
        inEvery((connection) => {
            expect(connection.format).toBeUndefined();
            for (const [protocol, format] of [
                ["shaped", "shaped"],
                ["cbor.2", "cbor.2"],
                ["cbor", "cbor"],
                ["", "cbor"],
                ["json", "cbor"],
            ] as const) {
                const generation = connectOn(connection, protocol);
                expect({ protocol, format: connection.format }).toEqual({ protocol, format });
                commandsOf(connection.step({ kind: "socket-closed", generation }));
                expect(connection.format).toBeUndefined();
            }
        }),
    );

    test(
        "shaped needs a shaped codec: without one the socket speaks cbor",
        inConnection((connection) => {
            connectOn(connection, "shaped");
            expect(connection.format).toBe("cbor");
        }),
    );

    test(
        "cbor.2: a request is framed in cbor.2, and a sized number in a reply is read as one",
        inEvery((connection) => {
            const generation = connectOn(connection, "cbor.2");
            const { write, commands } = answer(
                connection,
                generation,
                cbor2,
                { method: "query", params: [new Sqon.U8(7)] },
                new Sqon.U16(9),
            );
            const params = cbor2.decode<{ params: ReadonlyArray<unknown> }>(write.bytes).params;
            expect(params[0]).toBeInstanceOf(Sqon.U8);
            const settle = commands[0];
            if (settle?.kind !== "settle" || settle.outcome.kind !== "result")
                throw new Error("not a result");
            expect(settle.outcome.value).toBeInstanceOf(Sqon.U16);
        }),
    );

    test(
        "cbor: the same sized number is widened, as the server widens it",
        inEvery((connection) => {
            const generation = connectOn(connection, "cbor");
            const { write } = answer(
                connection,
                generation,
                cbor,
                { method: "query", params: [new Sqon.U8(7)] },
                1,
            );
            expect(cbor.decode<{ params: ReadonlyArray<unknown> }>(write.bytes).params).toEqual([
                7,
            ]);
        }),
    );

    test(
        "send-boundary per format: a value cbor.2 cannot carry is unwritable there, and written on cbor",
        inEvery((connection) => {
            const request: Request = { method: "query", params: [new Sqon.Future("1")] };
            const first = connectOn(connection, "cbor.2");
            const refused = connection.register("user", request);
            if (!refused.accepted) throw new Error("refused");
            expect(connection.next()).toMatchObject({
                kind: "unwritable",
                id: refused.id,
                sent: false,
            });
            expect(connection.next()).toBeUndefined();
            commandsOf(connection.step({ kind: "socket-closed", generation: first }));
            connectOn(connection, "cbor");
            const kept = connection.register("user", request);
            if (!kept.accepted) throw new Error("refused");
            expect(connection.next()).toMatchObject({ kind: "write", id: kept.id });
        }),
    );

    test(
        "shaped: the blocks of a reply, of a stream and of a live notification come as rows",
        inEvery((connection) => {
            const policy = bufferPolicy(4, "fail");
            if (policy === undefined) throw new Error("no policy");
            // Rows the shaped codec finds worth a block: wide integers, a fixed width each.
            const rows = Array.from({ length: 40 }, (_, at) => ({
                n: 1_000_000_000_000 + at,
                m: 2_000_000_000_000 + at,
            }));
            expect(
                shaped.decode<{ result: unknown }>(shaped.encode({ result: rows })).result,
            ).toBeInstanceOf(Sqon.ShapedBlock);
            const generation = connectOn(connection, "shaped");
            expect(connection.format).toBe("shaped");

            const reply = answer(connection, generation, shaped, query, rows).commands[0];
            expect(reply).toMatchObject({ kind: "settle", outcome: { kind: "result" } });
            if (reply?.kind !== "settle" || reply.outcome.kind !== "result")
                throw new Error("not a result");
            expect(reply.outcome.value).toEqual(rows);

            const streamed = connection.register("user", query, {
                stream: { requested: true, inTransaction: false, configured: true },
            });
            if (!streamed.accepted) throw new Error("refused");
            const { write } = sendNext(connection, at(3));
            expect(write.streamed).toBe(true);
            const id = shaped.decode<{ id: string }>(write.bytes).id;
            const frame = (result: unknown) =>
                commandsOf(
                    connection.step({
                        kind: "frame",
                        generation,
                        data: shaped.encode({ id, result }),
                        at: at(4),
                    }),
                );
            frame({ stream: "begin" });
            expect(frame({ stream: "rows", index: 0, values: rows })).toEqual([
                {
                    kind: "chunk",
                    id: streamed.id,
                    chunk: { kind: "rows", statement: 0, batch: 0, rows, traces: [] },
                },
            ]);

            const queryId = new Sqon.Uuid("018f0b50-6a2d-7000-8000-000000000003");
            // type assertion: the id of a live query as the server makes it
            const live = queryId.toString() as LiveQueryId;
            connection.step({ kind: "live-subscribe", generation, id: live, policy });
            const record = new Sqon.RecordId("person", "tobie");
            expect(
                commandsOf(
                    connection.step({
                        kind: "frame",
                        generation,
                        data: shaped.encode({
                            result: { id: queryId, action: "UPDATE", record, result: rows },
                        }),
                        at: at(5),
                    }),
                ),
            ).toEqual([{ kind: "live-ready", generation, id: live }]);
            const pulled = connection.pull(generation, live);
            expect(pulled.kind === "events" ? pulled.events[0].value : undefined).toEqual(rows);
        }),
    );

    test(
        "shaped: a block that cannot be read fails its own call as a protocol fault",
        inEvery((connection) => {
            const generation = connectOn(connection, "shaped");
            const made = connection.register("user", query);
            if (!made.accepted) throw new Error("refused");
            sendNext(connection, at(1));
            const rows = Array.from({ length: 40 }, (_, at) => ({ n: 1_000_000_000_000 + at }));
            // A real block, its version byte, the first past tag 57's seven-byte head, broken.
            const data = shaped.encode({ id: String(made.id), result: rows });
            const head = data.findIndex((byte, at) => byte === 0xd8 && data[at + 1] === 57);
            expect(head).toBeGreaterThan(0);
            data[head + 7] = 0xff;
            const settle = commandsOf(
                connection.step({ kind: "frame", generation, data, at: at(2) }),
            )[0];
            expect(settle).toMatchObject({
                kind: "settle",
                id: made.id,
                outcome: {
                    kind: "server-error",
                    sent: true,
                    error: { source: "protocol", reason: "unreadable-frame" },
                },
            });
        }),
    );
});

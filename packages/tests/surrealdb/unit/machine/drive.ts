/**
 * A scripted driver for the whole connection (`withConnection`), for the tests that port the 2.x
 * engine's tests onto the machine. It plays the part the 2.x tests gave a mock socket and a fake
 * clock: it runs the loop of decision 18 (step an input, apply its commands, then take `next()`
 * until it gives nothing and report each send), keeps the one wake the connection asked for, and
 * moves time forward only through `advance`, which ticks at each wake on the way.
 *
 * It does no I/O and keeps no state outside the instance. What it records is what a socket would
 * have seen and what the driver was told.
 */
import {
    type CallId,
    type CloseReason,
    type Connection,
    type ConnectionCommand,
    type ConnectionInput,
    type ConnectionOptions,
    type ConnectionStep,
    type Generation,
    type HeartbeatConfig,
    heartbeatConfig,
    type Instant,
    instantOf,
    type Outcome,
    type Request,
    type UserCallOptions,
} from "@surrealdb/connection";
import * as Sqon from "@surrealdb/sqon";

/** An instant, from a number known to be finite. */
export const at = (milliseconds: number): Instant => {
    const instant = instantOf(milliseconds);
    if (instant === undefined) throw new Error("not an instant");
    return instant;
};

/** A heartbeat, from lengths known to be one. */
export const heartbeat = (interval: number, timeout: number): HeartbeatConfig => {
    const config = heartbeatConfig(interval, timeout);
    if (config === undefined) throw new Error("not a heartbeat");
    return config;
};

export const codecs = {
    cbor: new Sqon.CborCodec({}),
    cbor2: new Sqon.CborCodec({ version: 2 }),
    shaped: new Sqon.ShapedCodec({}),
} as const;

/** The options of a connection: every codec, and the 2.x heartbeat unless one is given. */
export const options = (config?: HeartbeatConfig): ConnectionOptions => ({
    codecs,
    values: Sqon,
    ...(config === undefined ? {} : { heartbeat: config }),
});

/** A frame the driver handed to the socket, as the server reads it. */
export interface SentFrame {
    readonly id: string;
    readonly method: string;
    readonly params?: ReadonlyArray<unknown>;
    readonly session?: unknown;
    readonly txn?: unknown;
    readonly generation: number;
}

/**
 * What the scripted server does with a frame it was sent: it may answer with messages, which
 * arrive after the step that sent the frame has been applied, in order, as a socket delivers
 * them.
 */
export type Handler = (
    frame: SentFrame,
    reply: (message: Readonly<Record<string, unknown>>) => void,
) => void;

/** Why the driver failed: a step it expected to be taken was ignored. */
export class Ignored extends Error {}

export class Driver<Owner> {
    readonly connection: Connection<Owner>;
    /** Every frame handed to a socket, in order, on every socket. */
    readonly sent: Array<SentFrame> = [];
    /** Every command the connection gave, in order. */
    readonly commands: Array<ConnectionCommand<Owner>> = [];
    /** How each user call ended, by its id. */
    readonly outcomes = new Map<CallId<Owner>, Outcome<unknown>>();
    /** The calls that could not be framed, by their id, with the codec's cause. */
    readonly unwritable = new Map<CallId<Owner>, unknown>();
    /**
     * The calls held to be written again (`resendPending`) that could not be framed for a new
     * socket, by their id, with the codec's cause.
     */
    readonly abandoned = new Map<CallId<Owner>, unknown>();
    /** The sockets the connection told the driver to close, and why. */
    readonly closed: Array<{ readonly generation: number; readonly reason: CloseReason }> = [];
    /** `send` throws on the socket while this is true. */
    throwing = false;
    #now = 0;
    #wake: number | undefined;
    #handler: Handler | undefined;
    /** What the server sent and the driver has not stepped yet, with the socket it came on. */
    readonly #inbox: Array<{ readonly generation: Generation<Owner>; readonly data: Uint8Array }> =
        [];
    #pumping = false;

    constructor(connection: Connection<Owner>) {
        this.connection = connection;
    }

    get now(): number {
        return this.#now;
    }

    /** The time the connection asked to be woken at, if it did. */
    get wake(): number | undefined {
        return this.#wake;
    }

    /** The open socket's generation. */
    get generation(): Generation<Owner> {
        const state = this.connection.state;
        if (state.phase !== "handshaking" && state.phase !== "ready") throw new Error("no socket");
        return state.generation;
    }

    /** The codec the server writes in on the open socket. */
    get codec(): Sqon.ValueCodec<Uint8Array> {
        const format = this.connection.format;
        return format === "shaped"
            ? codecs.shaped
            : format === "cbor.2"
              ? codecs.cbor2
              : codecs.cbor;
    }

    /** The frames sent for `method`, on every socket. */
    requestsFor(method: string): ReadonlyArray<SentFrame> {
        return this.sent.filter((frame) => frame.method === method);
    }

    /** The scripted server answers each frame sent from now on with `handler`. */
    serve(handler: Handler | undefined): void {
        this.#handler = handler;
    }

    /** Steps one input, applies its commands, then sends what is due. */
    step(input: ConnectionInput<Owner>): ConnectionStep<Owner> {
        const result = this.connection.step(input);
        if (result.accepted) this.apply(result.commands);
        this.flush();
        return result;
    }

    /** Steps what the server sent, in order, until it has sent nothing more. */
    #pump(): void {
        if (this.#pumping) return;
        this.#pumping = true;
        try {
            for (
                let message = this.#inbox.shift();
                message !== undefined;
                message = this.#inbox.shift()
            ) {
                const state = this.connection.state;
                // A message of a socket that ended is never read.
                if (
                    (state.phase !== "handshaking" && state.phase !== "ready") ||
                    state.generation !== message.generation
                )
                    continue;
                this.step({
                    kind: "frame",
                    generation: message.generation,
                    data: message.data,
                    at: at(this.#now),
                });
            }
        } finally {
            this.#pumping = false;
        }
    }

    /** Steps one input that must be taken. */
    take(input: ConnectionInput<Owner>): ReadonlyArray<ConnectionCommand<Owner>> {
        const result = this.step(input);
        if (!result.accepted) throw new Ignored(result.ignored);
        return result.commands;
    }

    apply(commands: ReadonlyArray<ConnectionCommand<Owner>>): void {
        for (const command of commands) {
            this.commands.push(command);
            switch (command.kind) {
                case "settle":
                    if (command.origin === "user") this.outcomes.set(command.id, command.outcome);
                    break;
                case "wake-at":
                    this.#wake = command.at;
                    break;
                case "close-socket":
                    this.closed.push({ generation: command.generation, reason: command.reason });
                    this.#wake = undefined;
                    break;
                default:
                    break;
            }
        }
    }

    /** Takes `next()` until it gives nothing, and hands each write to the socket once. */
    flush(): void {
        for (;;) {
            const next = this.connection.next();
            if (next === undefined) break;
            if (next.kind === "unwritable") {
                this.unwritable.set(next.id, next.cause);
                continue;
            }
            if (next.kind === "abandoned") {
                this.abandoned.set(next.id, next.cause);
                continue;
            }
            const frame = this.codec.decode<Readonly<Record<string, unknown>>>(next.bytes);
            const codec = this.codec;
            const sent: SentFrame = {
                id: String(frame.id),
                method: String(frame.method),
                ...(Array.isArray(frame.params) ? { params: frame.params } : {}),
                ...("session" in frame ? { session: frame.session } : {}),
                ...("txn" in frame ? { txn: frame.txn } : {}),
                generation: next.generation,
            };
            if (!this.throwing) this.sent.push(sent);
            const result = this.connection.step({
                kind: "send-attempted",
                write: next,
                threw: this.throwing,
                at: at(this.#now),
            });
            if (!result.accepted) throw new Ignored(result.ignored);
            this.apply(result.commands);
            const generation = next.generation;
            if (!this.throwing)
                this.#handler?.(sent, (message) =>
                    this.#inbox.push({ generation, data: codec.encode(message) }),
                );
        }
        this.#pump();
    }

    /** Moves the clock forward by `milliseconds`, ticking at each wake on the way. */
    advance(milliseconds: number): void {
        const until = this.#now + milliseconds;
        while (this.#wake !== undefined && this.#wake <= until) {
            this.#now = this.#wake;
            this.#wake = undefined;
            this.step({ kind: "tick", at: at(this.#now) });
        }
        this.#now = until;
    }

    /** A socket opens on `protocol`. */
    open(protocol = "cbor"): void {
        this.take({ kind: "socket-opened", protocol, at: at(this.#now) });
    }

    /** The server answers the frame with `id`, on the open socket. */
    respond(message: Readonly<Record<string, unknown>>): ConnectionStep<Owner> {
        return this.step({
            kind: "frame",
            generation: this.generation,
            data: this.codec.encode(message),
            at: at(this.#now),
        });
    }

    /** The server sends these bytes on the open socket. */
    receive(data: Uint8Array): ConnectionStep<Owner> {
        return this.step({ kind: "frame", generation: this.generation, data, at: at(this.#now) });
    }

    /** The server pings the open socket. */
    serverPing(): void {
        this.take({ kind: "alive", generation: this.generation, at: at(this.#now) });
    }

    /** The open socket ends. */
    drop(): void {
        this.take({ kind: "socket-closed", generation: this.generation });
    }

    /** Opens a socket and runs the handshake: the version, and the session unauthenticated. */
    connect(protocol = "cbor", version = "surrealdb-3.3.4"): Generation<Owner> {
        this.open(protocol);
        const generation = this.generation;
        const made = this.connection.register(
            "internal",
            { method: "version" },
            generation,
            "version",
        );
        if (!made.accepted) throw new Error("refused");
        this.flush();
        const answer = this.connection.step({
            kind: "frame",
            generation,
            data: this.codec.encode({ id: String(made.id), result: version }),
            at: at(this.#now),
        });
        if (!answer.accepted) throw new Ignored(answer.ignored);
        this.apply(answer.commands);
        const settle = answer.commands.find(
            (command) => command.kind === "settle" && command.id === made.id,
        );
        if (settle?.kind !== "settle" || settle.passed?.step !== "version")
            throw new Error("no evidence");
        this.take({
            kind: "handshake-done",
            generation,
            version: settle.passed,
            authentication: "unauthenticated",
            restored: [],
        });
        return generation;
    }

    /** Registers a user call, and sends what is due. */
    call(request: Request, callOptions?: UserCallOptions): CallId<Owner> {
        const made = this.connection.register("user", request, callOptions);
        if (!made.accepted) throw new Error("refused");
        this.flush();
        return made.id;
    }

    /** The frame sent for the call `id`. */
    frameOf(id: CallId<Owner>): SentFrame {
        const frame = this.sent.find((each) => each.id === String(id));
        if (frame === undefined) throw new Error("not sent");
        return frame;
    }
}

/** The query every test sends. */
export const query: Request = { method: "query", params: ["SELECT * FROM person"] };

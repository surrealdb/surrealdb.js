/**
 * The connection against a real SurrealDB server, through a real WebSocket and no client: the
 * port of the 2.x protocol tests (`packages/tests/surrealdb/integration/protocol/websocket.test.ts`)
 * onto the machine, and what only a server can show of it: the handshake on evidence, a sign-in
 * and a restore, a buffered and a streamed query, a live query's notifications routed by id, the
 * heartbeat answered, a query cancelled on the server, and a socket lost and replaced.
 *
 * This file needs the `surreal` command and is not named `*.test.ts`, so `bun run v3:unit`, which
 * needs no server, does not run it. Run it by name:
 *
 *     cd packages/tests/surrealdb && bun test ./unit/machine/server.integration.ts
 *
 * The driver below is the loop of decision 18 over Bun's WebSocket, with the real clock: step an
 * input, apply its commands, take `next()` until it gives nothing, send each write once and
 * report it. It is a test's driver, so it uses timers and Promises, which the machine does not.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
    bufferPolicy,
    type CallId,
    type Chunk,
    type Connection,
    type ConnectionCommand,
    type ConnectionInput,
    type Generation,
    type HandshakeStep,
    type Instant,
    instantOf,
    type LiveEvent,
    type LiveQueryId,
    type Outcome,
    type Passed,
    type Request,
    type StreamChoice,
    withConnection,
} from "@surrealdb/connection";
import * as Sqon from "@surrealdb/sqon";
import { streaming, testOn } from "../../integration/server-version.ts";
import { codecs, heartbeat, options } from "./drive.ts";

// The server under test: the one `server-version.ts` reads, so a gate and the run agree.
const surreal = process.env.SURREAL_EXECUTABLE_PATH ?? Bun.which("surreal");

// ---------------------------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------------------------

interface Server {
    readonly port: number;
    readonly stop: () => Promise<void>;
}

const running: Array<Server> = [];

const healthy = async (port: number): Promise<boolean> => {
    try {
        return (await fetch(`http://127.0.0.1:${port}/health`)).status === 200;
    } catch {
        return false;
    }
};

const start = async (port: number): Promise<Server> => {
    if (surreal === null) throw new Error("the surreal command is not installed");
    const child = Bun.spawn(
        [
            surreal,
            "start",
            "--username",
            "root",
            "--password",
            "root",
            "--bind",
            `127.0.0.1:${port}`,
            "--log",
            "none",
            "memory",
        ],
        { stdout: "ignore", stderr: "ignore" },
    );
    for (let tries = 0; tries < 200 && !(await healthy(port)); tries++) await Bun.sleep(50);
    const server: Server = {
        port,
        stop: async () => {
            child.kill("SIGKILL");
            await child.exited;
        },
    };
    running.push(server);
    return server;
};

afterEach(async () => {
    for (const server of running.splice(0)) await server.stop();
});

const freePort = (): number => 20000 + Math.floor(Math.random() * 20000);

// ---------------------------------------------------------------------------------------------
// The driver
// ---------------------------------------------------------------------------------------------

const now = (): Instant => {
    const instant = instantOf(performance.now());
    if (instant === undefined) throw new Error("no clock");
    return instant;
};

/** A settle: its outcome, and the evidence of a handshake step it carried. */
interface Settled<Owner> {
    readonly outcome: Outcome<unknown>;
    readonly passed: Passed<Owner> | undefined;
}

class SocketDriver<Owner> {
    readonly connection: Connection<Owner>;
    /** Every phase the connection was seen in, in order, each once in a row. */
    readonly phases: Array<string> = [];
    /** Every method written, in order. */
    readonly written: Array<string> = [];
    readonly closes: Array<string> = [];
    readonly chunks = new Map<CallId<Owner>, Array<Chunk>>();
    #socket: WebSocket | undefined;
    #timer: ReturnType<typeof setTimeout> | undefined;
    readonly #waiting = new Map<CallId<Owner>, (settled: Settled<Owner>) => void>();
    readonly #live = new Map<LiveQueryId, () => void>();

    constructor(connection: Connection<Owner>) {
        this.connection = connection;
        this.#seen();
    }

    #seen(): void {
        const phase = this.connection.state.phase;
        if (this.phases.at(-1) !== phase) this.phases.push(phase);
    }

    get generation(): Generation<Owner> {
        const state = this.connection.state;
        if (state.phase !== "handshaking" && state.phase !== "ready") throw new Error("no socket");
        return state.generation;
    }

    step(input: ConnectionInput<Owner>): void {
        const result = this.connection.step(input);
        if (result.accepted) this.#apply(result.commands);
        this.#seen();
        this.#flush();
    }

    #apply(commands: ReadonlyArray<ConnectionCommand<Owner>>): void {
        for (const command of commands) {
            switch (command.kind) {
                case "settle": {
                    const waiter = this.#waiting.get(command.id);
                    this.#waiting.delete(command.id);
                    waiter?.({ outcome: command.outcome, passed: command.passed });
                    break;
                }
                case "chunk": {
                    const list = this.chunks.get(command.id) ?? [];
                    list.push(command.chunk);
                    this.chunks.set(command.id, list);
                    break;
                }
                case "wake-at":
                    clearTimeout(this.#timer);
                    this.#timer = setTimeout(
                        () => this.step({ kind: "tick", at: now() }),
                        Math.max(0, command.at - performance.now()),
                    );
                    break;
                case "close-socket":
                    this.closes.push(command.reason);
                    clearTimeout(this.#timer);
                    this.#socket?.close();
                    break;
                case "live-ready":
                    this.#live.get(command.id)?.();
                    break;
                default:
                    break;
            }
        }
    }

    #flush(): void {
        for (;;) {
            const next = this.connection.next();
            if (next === undefined) return;
            if (next.kind === "unwritable" || next.kind === "abandoned") continue;
            let threw = false;
            try {
                const socket = this.#socket;
                if (socket === undefined) throw new Error("no socket");
                // A copy, whose buffer is an `ArrayBuffer`, as `send` takes.
                socket.send(new Uint8Array(next.bytes));
                this.written.push(
                    String(codecs.cbor.decode<{ readonly method?: unknown }>(next.bytes).method),
                );
            } catch {
                threw = true;
            }
            const result = this.connection.step({
                kind: "send-attempted",
                write: next,
                threw,
                at: now(),
            });
            if (result.accepted) this.#apply(result.commands);
            this.#seen();
        }
    }

    /** Dials `url`. Resolves when the socket opened, or rejects when it failed first. */
    dial(url: string): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const socket = new WebSocket(url, ["cbor"]);
            socket.binaryType = "arraybuffer";
            let opened = false;
            /** The generation the machine gave this socket when it opened. */
            let mine: Generation<Owner> | undefined;
            socket.onopen = () => {
                opened = true;
                this.#socket = socket;
                this.step({ kind: "socket-opened", protocol: socket.protocol, at: now() });
                mine = this.generation;
                resolve();
            };
            socket.onmessage = (event) => {
                if (mine !== undefined)
                    this.step({ kind: "frame", generation: mine, data: event.data, at: now() });
            };
            socket.onclose = () => {
                if (!opened) reject(new Error("the socket did not open"));
                else if (mine !== undefined) this.step({ kind: "socket-closed", generation: mine });
            };
        });
    }

    /** Registers a call and waits for its settle. */
    #wait(id: CallId<Owner>): Promise<Settled<Owner>> {
        return new Promise((resolve) => {
            this.#waiting.set(id, resolve);
            this.#flush();
        });
    }

    async call(request: Request, stream?: StreamChoice): Promise<Settled<Owner>> {
        const made = this.connection.register(
            "user",
            request,
            stream === undefined ? {} : { stream },
        );
        if (!made.accepted) return { outcome: made.outcome, passed: undefined };
        return this.#wait(made.id);
    }

    /** Registers a user call and gives its id, without waiting. */
    send(request: Request, stream?: StreamChoice): CallId<Owner> {
        const made = this.connection.register(
            "user",
            request,
            stream === undefined ? {} : { stream },
        );
        if (!made.accepted) throw new Error("refused");
        this.#flush();
        return made.id;
    }

    async internal(request: Request, step: HandshakeStep): Promise<Settled<Owner>> {
        const made = this.connection.register("internal", request, this.generation, step);
        if (!made.accepted) throw new Error("refused");
        return this.#wait(made.id);
    }

    /**
     * The handshake: the version, a root sign-in and the namespace and database as a restore,
     * each passed only on the server's answer, then `handshake-done` with that evidence.
     */
    async handshake(): Promise<string> {
        const version = await this.internal({ method: "version" }, "version");
        const signedIn = await this.internal(
            { method: "signin", params: [{ user: "root", pass: "root" }] },
            "authenticate",
        );
        const used = await this.internal({ method: "use", params: ["test", "test"] }, "restore");
        if (
            version.passed?.step !== "version" ||
            signedIn.passed?.step !== "authenticate" ||
            used.passed?.step !== "restore"
        )
            throw new Error("a step of the handshake did not pass");
        this.step({
            kind: "handshake-done",
            generation: this.generation,
            version: version.passed,
            authentication: signedIn.passed,
            restored: [used.passed],
        });
        if (version.outcome.kind !== "result") throw new Error("no version");
        return String(version.outcome.value);
    }

    /** Waits until the reader of `id` has something to pull, then pulls it. */
    async events(id: LiveQueryId, count: number): Promise<ReadonlyArray<LiveEvent>> {
        const got: Array<LiveEvent> = [];
        while (got.length < count) {
            const pulled = this.connection.pull(this.generation, id);
            if (pulled.kind === "events") got.push(...pulled.events);
            else if (pulled.kind === "empty")
                await new Promise<void>((resolve) => this.#live.set(id, resolve));
            else throw new Error(`the reader ended: ${pulled.kind}`);
        }
        return got;
    }

    shutdown(): void {
        this.step({ kind: "shutdown", reason: "closed" });
        clearTimeout(this.#timer);
    }
}

/** Runs `body` with a driver of a new connection, and shuts it down after. */
const driving = <A>(
    body: <Owner>(driver: SocketDriver<Owner>) => Promise<A>,
    config = options(),
): Promise<A> =>
    withConnection(config, async <Owner>(connection: Connection<Owner>) => {
        const driver = new SocketDriver(connection);
        try {
            return await body(driver);
        } finally {
            driver.shutdown();
        }
    });

/** The result of the one statement of a query's buffered answer. */
const resultOf = (outcome: Outcome<unknown>): unknown => {
    if (outcome.kind !== "result" || !Array.isArray(outcome.value)) return undefined;
    const [first] = outcome.value;
    return typeof first === "object" && first !== null && "result" in first
        ? first.result
        : undefined;
};

// ---------------------------------------------------------------------------------------------
// The tests
// ---------------------------------------------------------------------------------------------

describe("WebSocket protocol", () => {
    test("basic connection", async () => {
        const { port } = await start(freePort());
        const version = await driving(async (driver) => {
            await driver.dial(`ws://127.0.0.1:${port}/rpc`);
            const version = await driver.handshake();
            expect(driver.connection.state.phase).toBe("ready");
            return version;
        });
        expect(version).toMatch(/^surrealdb-\d+\.\d+\.\d+/);
    });

    test("execute query", async () => {
        const { port } = await start(freePort());
        const info = await driving(async (driver) => {
            await driver.dial(`ws://127.0.0.1:${port}/rpc`);
            await driver.handshake();
            return resultOf(
                (await driver.call({ method: "query", params: ["INFO FOR ROOT"] })).outcome,
            );
        });
        expect(typeof info).toBe("object");
        expect(info).toHaveProperty("namespaces");
    });

    test("status events", async () => {
        const { port } = await start(freePort());
        const phases = await withConnection(options(), async (connection) => {
            const driver = new SocketDriver(connection);
            await driver.dial(`ws://127.0.0.1:${port}/rpc`);
            await driver.handshake();
            driver.shutdown();
            return driver.phases;
        });
        // 2.x's connecting, connected and disconnected, as the machine's phases.
        expect(phases).toEqual(["connecting", "handshaking", "ready", "closed"]);
    });

    test("connection unavailable", async () => {
        const port = freePort();
        const outcome = await withConnection(options(), async (connection) => {
            const driver = new SocketDriver(connection);
            await expect(driver.dial(`ws://127.0.0.1:${port}/rpc`)).rejects.toThrow();
            const call = driver.call({ method: "query", params: ["RETURN 1"] });
            // With no socket the call waits; the connection closing makes it unavailable.
            driver.shutdown();
            return (await call).outcome;
        });
        expect(outcome).toEqual({ kind: "unavailable", sent: false, reason: "closed" });
    });

    test("reconnect on disconnect", async () => {
        const port = freePort();
        let server = await start(port);
        await driving(async (driver) => {
            await driver.dial(`ws://127.0.0.1:${port}/rpc`);
            await driver.handshake();
            const first = driver.generation;
            const written = driver.send({ method: "query", params: ["SLEEP 10s"] });
            // A call the server cannot answer before it stops: it is still waiting then, so it
            // must end terminated, never with a result that won the race to the stop.
            const lost = driver.call({ method: "query", params: ["SLEEP 10s; RETURN 1"] });
            expect(driver.written.filter((method) => method === "query")).toHaveLength(2);
            await server.stop();
            for (
                let tries = 0;
                tries < 100 && driver.connection.state.phase !== "connecting";
                tries++
            )
                await Bun.sleep(20);
            expect(driver.connection.state.phase).toBe("connecting");
            // Nothing written to the lost socket is written again.
            expect(driver.connection.cancel(written)).toEqual({ was: "settled" });
            expect((await lost).outcome).toMatchObject({ kind: "terminated", sent: true });
            // A call made with no socket waits for the next one.
            const waiting = driver.call({ method: "query", params: ["RETURN 2"] });
            server = await start(port);
            await driver.dial(`ws://127.0.0.1:${port}/rpc`);
            await driver.handshake();
            expect(driver.generation).not.toBe(first);
            expect(resultOf((await waiting).outcome)).toBe(2);
            expect(driver.written.filter((method) => method === "query")).toHaveLength(3);
        });
    });

    test("a live query's notifications are routed to its reader", async () => {
        const { port } = await start(freePort());
        const events = await driving(async (driver) => {
            await driver.dial(`ws://127.0.0.1:${port}/rpc`);
            await driver.handshake();
            await driver.call({ method: "query", params: ["DEFINE TABLE person SCHEMALESS"] });
            const answer = await driver.call({
                method: "query",
                params: ["LIVE SELECT * FROM person"],
            });
            const queryId = resultOf(answer.outcome);
            if (!(queryId instanceof Sqon.Uuid)) throw new Error("no live query id");
            // type assertion: the id of a live query as the server made it
            const id = queryId.toString() as LiveQueryId;
            const policy = bufferPolicy(16, "fail");
            if (policy === undefined) throw new Error("no policy");
            driver.step({ kind: "live-subscribe", generation: driver.generation, id, policy });
            await driver.call({ method: "query", params: ["CREATE person:one SET n = 1"] });
            await driver.call({ method: "query", params: ["UPDATE person:one SET n = 2"] });
            return driver.events(id, 2);
        });
        expect(events.map((event) => event.action)).toEqual(["CREATE", "UPDATE"]);
        expect(events.map((event) => event.record.toString())).toEqual([
            "person:one",
            "person:one",
        ]);
    });

    test("a live query of one field's value delivers the scalar it holds (D39)", async () => {
        const { port } = await start(freePort());
        const events = await driving(async (driver) => {
            await driver.dial(`ws://127.0.0.1:${port}/rpc`);
            await driver.handshake();
            await driver.call({ method: "query", params: ["DEFINE TABLE selected SCHEMALESS"] });
            const answer = await driver.call({
                method: "query",
                params: ["LIVE SELECT VALUE n FROM selected"],
            });
            const queryId = resultOf(answer.outcome);
            if (!(queryId instanceof Sqon.Uuid)) throw new Error("no live query id");
            // type assertion: the id of a live query as the server made it
            const id = queryId.toString() as LiveQueryId;
            const policy = bufferPolicy(16, "fail");
            if (policy === undefined) throw new Error("no policy");
            driver.step({ kind: "live-subscribe", generation: driver.generation, id, policy });
            await driver.call({ method: "query", params: ["CREATE selected:1 SET n = 7"] });
            await driver.call({ method: "query", params: ["UPDATE selected:1 SET n = 'eight'"] });
            return driver.events(id, 2);
        });
        expect(events.map((event) => [event.action, event.value])).toEqual([
            ["CREATE", 7],
            ["UPDATE", "eight"],
        ]);
    });

    testOn(streaming)(
        "a query is streamed by the server, and its rows arrive as chunks",
        async () => {
            const { port } = await start(freePort());
            const { chunks, outcome } = await driving(async (driver) => {
                await driver.dial(`ws://127.0.0.1:${port}/rpc`);
                await driver.handshake();
                const settled = await driver.call(
                    { method: "query", params: ["SELECT * FROM [1, 2, 3]; RETURN 4"] },
                    { requested: true, inTransaction: false, configured: true },
                );
                const id = [...driver.chunks.keys()].at(-1);
                return {
                    chunks: id === undefined ? [] : (driver.chunks.get(id) ?? []),
                    outcome: settled.outcome,
                };
            });
            expect(outcome).toEqual({ kind: "result", sent: true, value: undefined });
            const rows = chunks.flatMap((chunk) =>
                chunk.kind === "rows" && chunk.statement === 0 ? chunk.rows : [],
            );
            expect(rows).toEqual([1, 2, 3]);
            expect(chunks.find((chunk) => chunk.statement === 1)).toMatchObject({
                kind: "single",
                value: 4,
            });
        },
    );

    test("the heartbeat is answered, and keeps the socket open", async () => {
        const { port } = await start(freePort());
        const { written, closes, phase } = await driving(
            async (driver) => {
                await driver.dial(`ws://127.0.0.1:${port}/rpc`);
                await driver.handshake();
                await Bun.sleep(700);
                return {
                    written: driver.written,
                    closes: [...driver.closes],
                    phase: driver.connection.state.phase,
                };
            },
            options(heartbeat(100, 500)),
        );
        expect(written.filter((method) => method === "ping").length).toBeGreaterThanOrEqual(4);
        expect(closes).toEqual([]);
        expect(phase).toBe("ready");
    });

    testOn(streaming)(
        "a streamed query that is left is cancelled on the server, once",
        async () => {
            const { port } = await start(freePort());
            const written = await driving(async (driver) => {
                await driver.dial(`ws://127.0.0.1:${port}/rpc`);
                await driver.handshake();
                const id = driver.send(
                    { method: "query", params: ["SLEEP 2s; RETURN 1"] },
                    { requested: true, inTransaction: false, configured: true },
                );
                await Bun.sleep(100);
                expect(driver.connection.cancel(id)).toMatchObject({ was: "written", sent: true });
                // The socket is still good after the cancel and its answer.
                const after = await driver.call({ method: "query", params: ["RETURN 5"] });
                expect(resultOf(after.outcome)).toBe(5);
                return driver.written;
            });
            expect(written.filter((method) => method === "query_cancel")).toHaveLength(1);
        },
    );
});

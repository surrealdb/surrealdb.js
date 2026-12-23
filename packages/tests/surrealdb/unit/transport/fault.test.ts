/**
 * Fault tests of the WebSocket transport, under a test clock, against a scripted server. Each is
 * named for the decision or the 2.x issue it covers. These are the lifetime rules a type cannot
 * prove: what happens first, what is let go of, and what is never done twice.
 */
import { describe, expect, test } from "bun:test";
import { Auth, Surreal } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { connect, open } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "./clock.ts";
import { answer, fakeServer } from "./fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";

/** A reconnect schedule without jitter, so the clock can be stepped to the next attempt. */
const everySecond = Schedule.spaced("1 second");

type Tagged = { readonly _tag: string };
const errorOf = <E extends Tagged>(exit: Exit.Exit<unknown, E>): E | undefined => {
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" ? found.value : undefined;
};

describe("#749: starting does not wait on the peer", () => {
    test("a refused sign-in ends startup without a close event or advancing the clock", async () => {
        const server = fakeServer({ version: "surrealdb-4.0.2" });
        const layer = Surreal.layerWebSocket(url, {
            auth: Auth.provider(
                Effect.succeed({ username: "fixture", password: Redacted.make("fixture") }),
            ),
            transport: { dial: server.dial },
            reconnect: everySecond,
        });
        await run(
            Effect.gen(function* () {
                const start = yield* Effect.forkScoped(
                    Effect.exit(Effect.scoped(Layer.build(layer))),
                );
                yield* settle;
                const [call] = server.pending("signin");
                if (!call) throw new Error("expected sign-in");
                expect(start.pollUnsafe()).toBeUndefined();
                server.error(call, {
                    code: -32000,
                    kind: "NotAllowed",
                    message: "fixture refused",
                    details: { kind: "Auth", details: { kind: "InvalidAuth" } },
                });
                const exit = yield* Fiber.join(start);
                expect(errorOf(exit)?._tag).toBe("SurrealAuthenticationError");
                expect(server.sockets[0]?.closes).toBe(1);
                expect(server.sockets[0]?.listening).toBe(0);
                yield* TestClock.adjust("1 second");
                expect(server.sockets).toHaveLength(1);
                expect(server.received.map((r) => r.method)).toEqual(["version", "signin"]);
            }),
        );
    });

    test("a refused server version fails ready at once, without the socket's close event", async () => {
        const server = fakeServer({ version: "surrealdb-1.5.0" });
        const exit = await run(
            Effect.exit(connect(url, { dial: server.dial, reconnect: everySecond })),
        );
        expect(errorOf(exit)?._tag).toBe("SurrealUnsupportedVersionError");
        // The fake never reports `close`: the socket was let go of without waiting for it.
        expect(server.sockets).toHaveLength(1);
        expect(server.sockets[0]?.listening).toBe(0);
        expect(server.sockets[0]?.closes).toBe(1);
    });

    test("N02: a restore call the server refuses is dropped; the same socket becomes ready and the calls go", async () => {
        const server = fakeServer();
        await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                // The session selects a namespace: every new socket must select it again.
                const use = yield* Effect.forkScoped(
                    connection.request({ method: "use", params: ["ns", "db"] }),
                );
                yield* settle;
                answer(server, "use", null);
                yield* Fiber.join(use);
                server.sockets[0]?.emit("close", { code: 1006 });
                const query = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["RETURN 1"] }),
                );
                yield* settle;
                yield* TestClock.adjust("1 second");
                yield* settle;
                // The second socket's restore is refused: the server answered, so the attempt
                // goes on without it, and the selection is no longer restored.
                const [refused] = server.pending("use");
                if (refused !== undefined) {
                    server.error(refused, { code: 0, kind: "NotFound", message: "" });
                }
                yield* settle;
                answer(server, "query", [1]);
                expect(yield* Fiber.join(query)).toEqual([1]);
            }),
        );
        expect(server.sockets).toHaveLength(2);
        const onEach = server.sockets.map((socket) =>
            server.received
                .filter((request) => request.socket === socket)
                .map((request) => request.method),
        );
        expect(onEach).toEqual([
            ["version", "use"],
            ["version", "use", "query"],
        ]);
    });
});

describe("#750: a missing pong ends the socket at once", () => {
    test("the written calls fail in the same moment, with no close event, and the client dials again", async () => {
        const server = fakeServer();
        await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const query = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["SLEEP 1m"] }),
                );
                yield* settle;
                yield* TestClock.adjust("30 seconds");
                yield* settle;
                expect(server.pending("ping")).toHaveLength(1);
                yield* TestClock.adjust("9999 millis");
                yield* settle;
                expect(query.pollUnsafe()).toBeUndefined();
                yield* TestClock.adjust("1 millis");
                yield* settle;
                // No close event was emitted by the fake: the pong's deadline alone ended it.
                const exit = query.pollUnsafe();
                expect(exit !== undefined && errorOf(exit)?._tag).toBe(
                    "SurrealCallTerminatedError",
                );
                expect(server.sockets[0]?.listening).toBe(0);
                expect(yield* connection.status.current).toBe("reconnecting");
                yield* TestClock.adjust("1 second");
                yield* settle;
                expect(server.sockets).toHaveLength(2);
                // The replacement is live while the old socket is still closing.
                expect(server.sockets[0]?.closes).toBe(1);
                server.sockets[0]?.emit("close", { code: 1000 });
                yield* settle;
                expect(yield* connection.status.current).toBe("connected");
                expect(server.sockets[1]?.closes).toBe(0);
                expect(server.received.filter((r) => r.method === "query")).toHaveLength(1);
            }),
        );
    });

    test("a pong in time keeps the socket", async () => {
        const server = fakeServer();
        await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                for (let beat = 0; beat < 3; beat++) {
                    yield* TestClock.adjust("30 seconds");
                    yield* settle;
                    const [ping] = server.pending("ping");
                    expect(ping).toBeDefined();
                    if (ping !== undefined) server.result(ping, null);
                    yield* settle;
                }
                yield* TestClock.adjust("10 seconds");
                yield* settle;
                expect(server.sockets).toHaveLength(1);
                expect(yield* connection.status.current).toBe("connected");
            }),
        );
    });
});

describe("#751: nothing of an old socket outlives it", () => {
    test("after a reconnect, the old socket's frames and close change nothing", async () => {
        const server = fakeServer();
        await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const old = server.sockets[0];
                old?.emit("close", { code: 1006 });
                yield* settle;
                yield* TestClock.adjust("1 second");
                yield* settle;
                const query = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["RETURN 1"] }),
                );
                yield* settle;
                const [pending] = server.pending("query");
                expect(pending?.socket).toBe(server.sockets[1]);
                expect(old?.listening).toBe(0);
                // A late answer on the old socket, for the id of the new call, and a late close.
                if (pending !== undefined && old !== undefined) {
                    server.result({ ...pending, socket: old }, "stale");
                    old.emit("close", { code: 1000 });
                }
                yield* settle;
                expect(query.pollUnsafe()).toBeUndefined();
                expect(yield* connection.status.current).toBe("connected");
                if (pending !== undefined) server.result(pending, "fresh");
                expect(yield* Fiber.join(query)).toBe("fresh");
            }),
        );
    });
});

describe("#752: a call is written once, after the restore, and never again", () => {
    test("a call made while reconnecting waits for the restore of the next socket", async () => {
        const server = fakeServer();
        await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const use = yield* Effect.forkScoped(
                    connection.request({ method: "use", params: ["ns", "db"] }),
                );
                yield* settle;
                answer(server, "use", null);
                yield* Fiber.join(use);
                server.sockets[0]?.emit("close", { code: 1006 });
                const query = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["CREATE x"] }),
                );
                yield* settle;
                yield* TestClock.adjust("1 second");
                yield* settle;
                // The restore's `use` is written; the call that waited is not, until it passes.
                expect(server.pending("use")).toHaveLength(1);
                expect(server.pending("query")).toHaveLength(0);
                answer(server, "use", null);
                yield* settle;
                answer(server, "query", "done");
                expect(yield* Fiber.join(query)).toBe("done");
            }),
        );
        const queries = server.received.filter((request) => request.method === "query");
        expect(queries).toHaveLength(1);
        const methods = server.received
            .filter((request) => request.socket === server.sockets[1])
            .map((request) => request.method);
        expect(methods).toEqual(["version", "use", "query"]);
    });
});

describe("#753: the request timeout covers the wait for a connection", () => {
    test("a call that waited for a connection and timed out says it was not sent", async () => {
        const server = fakeServer({ sockets: () => "manual" });
        const exit = await run(
            Effect.gen(function* () {
                const connection = yield* open(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(
                        connection.request(
                            { method: "query", params: ["x"] },
                            { timeout: "5 seconds" },
                        ),
                    ),
                );
                yield* settle;
                yield* TestClock.adjust("5 seconds");
                yield* settle;
                return yield* Fiber.join(fiber);
            }),
        );
        const error = errorOf(exit);
        expect(error?._tag).toBe("SurrealTimeoutError");
        expect(error?._tag === "SurrealTimeoutError" ? error.sent : undefined).toBe(false);
    });

    test("a call that was written and timed out says it was sent", async () => {
        const server = fakeServer();
        const exit = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(
                        connection.request(
                            { method: "query", params: ["x"] },
                            { timeout: "5 seconds" },
                        ),
                    ),
                );
                yield* settle;
                expect(server.pending("query")).toHaveLength(1);
                yield* TestClock.adjust("5 seconds");
                yield* settle;
                return yield* Fiber.join(fiber);
            }),
        );
        const error = errorOf(exit);
        expect(error?._tag).toBe("SurrealTimeoutError");
        expect(error?._tag === "SurrealTimeoutError" ? error.sent : undefined).toBe(true);
    });

    test("decision 19: a call that timed out is withdrawn, so its late answer settles nothing", async () => {
        const server = fakeServer();
        await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const first = yield* Effect.forkScoped(
                    Effect.exit(
                        connection.request(
                            { method: "query", params: ["1"] },
                            { timeout: "1 second" },
                        ),
                    ),
                );
                yield* settle;
                yield* TestClock.adjust("1 second");
                yield* settle;
                yield* Fiber.join(first);
                const [late] = server.pending("query");
                if (late !== undefined) server.result(late, "late");
                // The connection carries on: the next call gets its own answer.
                const second = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["2"] }),
                );
                yield* settle;
                const [next] = server.pending("query");
                if (next !== undefined) server.result(next, "second");
                expect(yield* Fiber.join(second)).toBe("second");
            }),
        );
    });

    test("a timer longer than 2^31 ms fires at its time, not at once and not never", async () => {
        const server = fakeServer({ sockets: () => "manual" });
        const days30 = 30 * 24 * 60 * 60 * 1000;
        expect(days30).toBeGreaterThan(2 ** 31);
        await run(
            Effect.gen(function* () {
                const connection = yield* open(url, {
                    dial: server.dial,

                    // One dial only: the socket stays connecting for ever.
                    reconnect: Schedule.recurs(0),
                });
                const fiber = yield* Effect.forkScoped(
                    connection.request({ method: "ping" }, { timeout: "30 days" }),
                );
                yield* settle;
                yield* TestClock.adjust(days30 - 1);
                yield* settle;
                expect(fiber.pollUnsafe()).toBeUndefined();
                yield* TestClock.adjust(1);
                yield* settle;
                const exit = fiber.pollUnsafe();
                const error = exit === undefined ? undefined : errorOf(exit);
                expect(error?._tag).toBe("SurrealTimeoutError");
                expect(error?._tag === "SurrealTimeoutError" ? error.sent : undefined).toBe(false);
            }),
        );
    });
});

describe("decision 18: one synchronous section, through the whole transport", () => {
    test("a send that throws: that call is terminated as sent, the next waits and is written once to the next socket", async () => {
        const server = fakeServer({ version: undefined });
        await run(
            Effect.gen(function* () {
                const connection = yield* open(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const first = yield* Effect.forkScoped(
                    Effect.exit(connection.request({ method: "query", params: ["1"] })),
                );
                const second = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["2"] }),
                );
                yield* settle;
                const [version] = server.pending("version");
                const socket = server.sockets[0];
                if (version === undefined || socket === undefined) throw new Error("no handshake");
                // The handshake finishes, and the waiting calls are handed over one at a time in
                // that turn: the first send throws, so the second is never attempted on it.
                socket.failSend = new Error("socket gone");
                server.result(version, "surrealdb-2.2.2");
                yield* settle;
                const exit = yield* Fiber.join(first);
                expect(errorOf(exit)?._tag).toBe("SurrealCallTerminatedError");
                expect(second.pollUnsafe()).toBeUndefined();
                yield* TestClock.adjust("1 second");
                yield* settle;
                const [again] = server.pending("version");
                if (again !== undefined) server.result(again, "surrealdb-2.2.2");
                yield* settle;
                const queries = server.received.filter((request) => request.method === "query");
                expect(queries.map((request) => request.params)).toEqual([["2"]]);
                const [pending] = queries;
                if (pending !== undefined) server.result(pending, 2);
                expect(yield* Fiber.join(second)).toBe(2);
            }),
        );
    });

    test("an unreadable frame ends the socket, and its written calls fail as sent", async () => {
        const server = fakeServer();
        await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const query = yield* Effect.forkScoped(
                    Effect.exit(connection.request({ method: "query", params: ["x"] })),
                );
                yield* settle;
                const socket = server.sockets[0];
                if (socket !== undefined) server.garble(socket);
                const exit = yield* Fiber.join(query);
                expect(errorOf(exit)?._tag).toBe("SurrealCallTerminatedError");
            }),
        );
    });
});

describe("decision 22: no fiber outlives the client", () => {
    test("after the scope closes nothing dials, pings or listens, however long the clock runs", async () => {
        const server = fakeServer();
        await run(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const connection = yield* Scope.provide(
                    connect(url, { dial: server.dial, reconnect: everySecond }),
                    scope,
                );
                yield* TestClock.adjust("30 seconds");
                yield* settle;
                const before = server.received.length;
                yield* Scope.close(scope, Exit.void);
                yield* TestClock.adjust("1 day");
                yield* settle;
                expect(server.received.length).toBe(before);
                expect(server.sockets).toHaveLength(1);
                expect(server.sockets.every((socket) => socket.listening === 0)).toBe(true);
                expect(yield* connection.status.current).toBe("closed");
            }),
        );
    });
});

describe("decision 20: interrupting a call abandons it, other than by its timeout", () => {
    test("a written call that is interrupted stops waiting; its late answer settles nothing, and it is never written again", async () => {
        const server = fakeServer();
        const outcome = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const call = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["CREATE x"] }),
                );
                yield* settle;
                expect(server.pending("query")).toHaveLength(1);
                yield* Fiber.interrupt(call);
                // The server carries on and answers; the transport has withdrawn the call.
                answer(server, "query", "late");
                const after = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["RETURN 1"] }),
                );
                yield* settle;
                answer(server, "query", 1);
                const value = yield* Fiber.join(after);
                server.sockets[0]?.emit("close", { code: 1006 });
                yield* TestClock.adjust("1 second");
                yield* settle;
                return { value, interrupted: call.pollUnsafe() };
            }),
        );
        expect(outcome.value).toBe(1);
        expect(outcome.interrupted !== undefined && Exit.hasInterrupts(outcome.interrupted)).toBe(
            true,
        );
        const creates = server.received.filter(
            (each) => each.method === "query" && JSON.stringify(each.params) === '["CREATE x"]',
        );
        expect(creates).toHaveLength(1);
        expect(server.sockets).toHaveLength(2);
    });

    test("a call interrupted while it waits for a connection is withdrawn, and never written", async () => {
        const server = fakeServer({ sockets: () => "manual" });
        await run(
            Effect.gen(function* () {
                const connection = yield* open(url, { dial: server.dial, reconnect: everySecond });
                const call = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["CREATE x"] }),
                );
                yield* settle;
                yield* Fiber.interrupt(call);
                server.sockets[0]?.accept("cbor");
                yield* settle;
                yield* connection.ready;
            }),
        );
        expect(server.received.map((each) => each.method)).toEqual(["version"]);
    });
});

describe("a half-open socket", () => {
    test("a socket that opens and never answers the handshake fails its attempt in time, and the client dials again", async () => {
        const server = fakeServer({ version: undefined });
        await run(
            Effect.gen(function* () {
                const connection = yield* open(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                    handshakeTimeout: "10 seconds",
                });
                yield* settle;
                expect(server.pending("version")).toHaveLength(1);
                yield* TestClock.adjust("10 seconds");
                yield* settle;
                // The silent socket was let go of without its close event, and another dialled.
                expect(server.sockets[0]?.listening).toBe(0);
                expect(server.sockets[0]?.closes).toBe(1);
                yield* TestClock.adjust("1 second");
                yield* settle;
                expect(server.sockets).toHaveLength(2);
                const [version] = server
                    .pending("version")
                    .filter((each) => each.socket === server.sockets[1]);
                if (version !== undefined) server.result(version, "surrealdb-2.2.2");
                yield* settle;
                yield* connection.ready;
                expect(yield* connection.status.current).toBe("connected");
            }),
        );
    });

    test("a ready socket that goes silent is ended by the heartbeat, and a streamed query on it fails as terminated", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const exit = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                    heartbeat: { interval: 30_000, timeout: 10_000 },
                });
                const reader = yield* Effect.forkScoped(
                    Effect.exit(
                        Stream.runDrain(connection.stream({ method: "query", params: ["x"] })),
                    ),
                );
                yield* settle;
                const [request] = server.pending("query_stream");
                if (request !== undefined) server.frame(request, { stream: "begin" });
                // From here the peer is silent: no frame, no pong, no close event.
                yield* TestClock.adjust("40 seconds");
                yield* settle;
                return yield* Fiber.join(reader);
            }),
        );
        expect(errorOf(exit)?._tag).toBe("SurrealCallTerminatedError");
        expect(server.sockets[0]?.listening).toBe(0);
    });
});

describe("decision 22: closing while a connect is pending", () => {
    test("the socket that is still opening is closed and let go of, ready fails, and nothing dials again", async () => {
        const server = fakeServer({ sockets: () => "manual" });
        const results = await run(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const connection = yield* Scope.provide(
                    open(url, { dial: server.dial, reconnect: everySecond }),
                    scope,
                );
                const ready = yield* Effect.forkScoped(Effect.exit(connection.ready));
                const waiting = yield* Effect.forkScoped(
                    Effect.exit(connection.request({ method: "ping" })),
                );
                yield* settle;
                expect(server.sockets).toHaveLength(1);
                yield* Scope.close(scope, Exit.void);
                yield* TestClock.adjust("1 hour");
                yield* settle;
                return {
                    ready: yield* Fiber.join(ready),
                    waiting: yield* Fiber.join(waiting),
                };
            }),
        );
        expect(errorOf(results.ready)?._tag).toBe("SurrealConnectError");
        expect(errorOf(results.waiting)?._tag).toBe("SurrealConnectionUnavailableError");
        expect(server.sockets).toHaveLength(1);
        expect(server.sockets[0]?.listening).toBe(0);
        expect(server.sockets[0]?.closes).toBe(1);
        expect(server.received).toHaveLength(0);
    });
});

describe("a 30-day timer", () => {
    test("a reconnect wait of 30 days, longer than 2^31 ms, dials at its time: not at once, and not never", async () => {
        const server = fakeServer();
        const days30 = 30 * 24 * 60 * 60 * 1000;
        expect(days30).toBeGreaterThan(2 ** 31);
        await run(
            Effect.gen(function* () {
                yield* connect(url, { dial: server.dial, reconnect: Schedule.spaced("30 days") });
                server.sockets[0]?.emit("close", { code: 1006 });
                yield* settle;
                yield* TestClock.adjust(days30 - 1);
                yield* settle;
                expect(server.sockets).toHaveLength(1);
                yield* TestClock.adjust(1);
                yield* settle;
                expect(server.sockets).toHaveLength(2);
            }),
        );
    });
});

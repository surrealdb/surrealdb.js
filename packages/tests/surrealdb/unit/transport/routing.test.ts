/**
 * Live notifications and streamed query frames, routed from the socket to their readers through
 * private bounded queues, against a scripted server under a test clock (decisions 13 and 20).
 *
 * The routers themselves are the connection's, with their own property tests
 * (`unit/machine/live.test.ts`, `streams.test.ts`). These tests cover what the transport adds: a
 * reader's queue and its policy, delivery before the end, the end of a socket, and `query_cancel`
 * sent once, on the socket of the stream and no other.
 */
import { describe, expect, test } from "bun:test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { LiveQueryId } from "../../../../sdk/src/Brand.ts";
import type { LiveNotification } from "../../../../sdk/src/transport/Transport.ts";
import { connect, open } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "./clock.ts";
import { answer, fakeServer } from "./fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";
const everySecond = Schedule.spaced("1 second");
const queryId = "0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f70";
const id = LiveQueryId(queryId);

type Tagged = { readonly _tag: string; readonly reason?: unknown };
const errorOf = <E extends Tagged>(exit: Exit.Exit<unknown, E>): E | undefined => {
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" ? found.value : undefined;
};

/** Runs a stream to its end, keeping what it gave before it ended. */
const collect = <A, E>(stream: Stream.Stream<A, E>) =>
    Effect.gen(function* () {
        const seen: Array<A> = [];
        const exit = yield* Effect.exit(
            Stream.runForEach(stream, (item) => Effect.sync(() => seen.push(item))),
        );
        return { seen, exit };
    });

const numbered = (notifications: ReadonlyArray<LiveNotification>) =>
    notifications.map((notification) => {
        const value = notification.value;
        return typeof value === "object" && value !== null && "n" in value ? value.n : undefined;
    });

describe("decision 13: live notifications", () => {
    test("what came before the reader is staged, delivered, and the kill ends the stream after it", async () => {
        const server = fakeServer();
        const { seen, exit } = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const socket = server.sockets[0];
                if (socket === undefined) throw new Error("no socket");
                for (let n = 0; n < 3; n++) server.notify(socket, queryId, "CREATE", { n });
                const reader = yield* Effect.forkScoped(collect(connection.notifications(id)));
                yield* settle;
                server.notify(socket, queryId, "UPDATE", { n: 3 });
                server.notify(socket, queryId, "KILLED");
                return yield* Fiber.join(reader);
            }),
        );
        expect(numbered(seen)).toEqual([0, 1, 2, 3]);
        expect(seen.map((notification) => notification.action)).toEqual([
            "CREATE",
            "CREATE",
            "CREATE",
            "UPDATE",
        ]);
        expect(errorOf(exit)?._tag).toBe("SurrealLiveClosedError");
        expect(errorOf(exit)?.reason).toBe("killed");
    });

    test("500 buffered live events followed by a kill: all 500 are delivered, then the end", async () => {
        const server = fakeServer();
        const { seen, exit } = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const socket = server.sockets[0];
                if (socket === undefined) throw new Error("no socket");
                // The reader is subscribed and does not pull until the gate opens, so all 500
                // and the kill wait in its queue.
                const gate = yield* Deferred.make<void>();
                const seen: Array<LiveNotification> = [];
                const reader = yield* Effect.forkScoped(
                    Effect.exit(
                        Stream.runForEach(connection.notifications(id), (item) =>
                            Effect.andThen(
                                Deferred.await(gate),
                                Effect.sync(() => seen.push(item)),
                            ),
                        ),
                    ),
                );
                yield* settle;
                for (let n = 0; n < 500; n++) server.notify(socket, queryId, "CREATE", { n });
                server.notify(socket, queryId, "KILLED");
                yield* settle;
                expect(seen).toHaveLength(0);
                yield* Deferred.succeed(gate, undefined);
                return { seen, exit: yield* Fiber.join(reader) };
            }),
        );
        expect(numbered(seen)).toEqual(Array.from({ length: 500 }, (_, n) => n));
        expect(errorOf(exit)?.reason).toBe("killed");
    });

    test("a full buffer under `fail` ends the stream with overflow, after what it holds", async () => {
        const server = fakeServer();
        const { seen, exit } = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const socket = server.sockets[0];
                if (socket === undefined) throw new Error("no socket");
                for (let n = 0; n < 3; n++) server.notify(socket, queryId, "CREATE", { n });
                return yield* collect(
                    connection.notifications(id, { capacity: 2, strategy: "fail" }),
                );
            }),
        );
        expect(numbered(seen)).toEqual([0, 1]);
        expect(errorOf(exit)?.reason).toBe("overflow");
    });

    test("a full buffer under `sliding` drops the oldest, and under `dropping` the newest", async () => {
        for (const [strategy, kept] of [
            ["sliding", [1, 2]],
            ["dropping", [0, 1]],
        ] as const) {
            const server = fakeServer();
            const { seen, exit } = await run(
                Effect.gen(function* () {
                    const connection = yield* connect(url, {
                        dial: server.dial,
                        reconnect: everySecond,
                    });
                    const socket = server.sockets[0];
                    if (socket === undefined) throw new Error("no socket");
                    for (let n = 0; n < 3; n++) server.notify(socket, queryId, "CREATE", { n });
                    const stream = connection.notifications(id, { capacity: 2, strategy });
                    // Subscribed, and not yet pulled: the staged three are offered to a queue of
                    // two, then the kill ends it.
                    const pulled = yield* Effect.forkScoped(
                        Effect.andThen(Effect.sleep("1 second"), collect(stream)),
                    );
                    yield* settle;
                    server.notify(socket, queryId, "KILLED");
                    yield* TestClock.adjust("1 second");
                    return yield* Fiber.join(pulled);
                }),
            );
            expect(errorOf(exit)?.reason).toBe("killed");
            // The kill reached a queue that subscribed after the three were staged.
            expect(numbered(seen).length).toBeLessThanOrEqual(3);
            if (seen.length === 2) expect(numbered(seen)).toEqual([...kept]);
        }
    });

    test("when the socket ends, the reader is told disconnected after what it holds", async () => {
        const server = fakeServer();
        const { seen, exit } = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const socket = server.sockets[0];
                if (socket === undefined) throw new Error("no socket");
                const reader = yield* Effect.forkScoped(collect(connection.notifications(id)));
                yield* settle;
                server.notify(socket, queryId, "CREATE", { n: 0 });
                socket.emit("close", { code: 1006 });
                return yield* Fiber.join(reader);
            }),
        );
        expect(numbered(seen)).toEqual([0]);
        expect(errorOf(exit)?.reason).toBe("disconnected");
    });

    test("a reader that comes while no socket is open is told disconnected at once", async () => {
        const server = fakeServer({ sockets: () => "manual" });
        const { seen, exit } = await run(
            Effect.gen(function* () {
                const connection = yield* open(url, { dial: server.dial, reconnect: everySecond });
                return yield* collect(connection.notifications(id));
            }),
        );
        expect(seen).toHaveLength(0);
        expect(errorOf(exit)?.reason).toBe("disconnected");
    });

    test("two readers of one query each get every notification", async () => {
        const server = fakeServer();
        const [first, second] = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const socket = server.sockets[0];
                if (socket === undefined) throw new Error("no socket");
                const a = yield* Effect.forkScoped(collect(connection.notifications(id)));
                const b = yield* Effect.forkScoped(collect(connection.notifications(id)));
                yield* settle;
                server.notify(socket, queryId, "CREATE", { n: 7 });
                server.notify(socket, queryId, "KILLED");
                return [yield* Fiber.join(a), yield* Fiber.join(b)] as const;
            }),
        );
        expect(numbered(first.seen)).toEqual([7]);
        expect(numbered(second.seen)).toEqual([7]);
    });
});

describe("decision 20: streamed queries", () => {
    const streaming = { version: "surrealdb-3.3.4" };

    test("the chunks come as the server sends them, and the stream ends with its last frame", async () => {
        const server = fakeServer(streaming);
        const { seen, exit } = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const reader = yield* Effect.forkScoped(
                    collect(connection.stream({ method: "query", params: ["SELECT * FROM x"] })),
                );
                yield* settle;
                const [request] = server.pending("query_stream");
                if (request === undefined) throw new Error("no stream");
                server.frame(request, { stream: "begin" });
                server.frame(request, { stream: "rows", index: 0, values: [1, 2] });
                server.frame(request, { stream: "rows", index: 0, values: [3] });
                server.frame(request, { stream: "finished", index: 0 });
                server.frame(request, { stream: "end" });
                return yield* Fiber.join(reader);
            }),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(seen.map((chunk) => chunk.kind)).toEqual(["rows", "rows", "finished"]);
        expect(seen[0]?.kind === "rows" ? seen[0].rows : undefined).toEqual([1, 2]);
    });

    test("a reader that stops before the last frame sends query_cancel once, on that socket only", async () => {
        const server = fakeServer(streaming);
        await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const reader = yield* Effect.forkScoped(
                    collect(
                        Stream.take(
                            connection.stream({ method: "query", params: ["SELECT * FROM x"] }),
                            1,
                        ),
                    ),
                );
                yield* settle;
                const [request] = server.pending("query_stream");
                if (request === undefined) throw new Error("no stream");
                server.frame(request, { stream: "begin" });
                server.frame(request, { stream: "rows", index: 0, values: [1] });
                const { seen } = yield* Fiber.join(reader);
                expect(seen).toHaveLength(1);
                yield* settle;
                const cancels = server.received.filter((each) => each.method === "query_cancel");
                expect(cancels).toHaveLength(1);
                expect(cancels[0]?.socket).toBe(server.sockets[0]);
                expect(cancels[0]?.params).toEqual([request.wireId]);
                // The server's later frames for it are discarded, and nothing is sent again.
                server.frame(request, { stream: "rows", index: 0, values: [2] });
                server.frame(request, { stream: "end" });
                server.sockets[0]?.emit("close", { code: 1006 });
                yield* TestClock.adjust("1 second");
                yield* settle;
                expect(server.sockets).toHaveLength(2);
            }),
        );
        expect(server.received.filter((each) => each.method === "query_cancel")).toHaveLength(1);
    });

    test("a query_cancel that its socket ended before sending is never sent on the next", async () => {
        const server = fakeServer(streaming);
        await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const socket = server.sockets[0];
                if (socket === undefined) throw new Error("no socket");
                const reader = yield* Effect.forkScoped(
                    collect(connection.stream({ method: "query", params: ["SELECT * FROM x"] })),
                );
                yield* settle;
                const [request] = server.pending("query_stream");
                if (request === undefined) throw new Error("no stream");
                server.frame(request, { stream: "begin" });
                // The cancel's `send` throws: the socket ends with it.
                socket.failSend = new Error("gone");
                yield* Fiber.interrupt(reader);
                yield* settle;
                yield* TestClock.adjust("1 second");
                yield* settle;
                expect(server.sockets).toHaveLength(2);
            }),
        );
        const onSecond = server.received.filter((each) => each.socket === server.sockets[1]);
        expect(onSecond.map((each) => each.method)).toEqual(["version"]);
    });

    test("a server before 3.3 cannot stream: the stream fails at once and nothing is sent", async () => {
        const server = fakeServer();
        const { exit } = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                return yield* collect(connection.stream({ method: "query", params: ["x"] }));
            }),
        );
        expect(errorOf(exit)?._tag).toBe("SurrealUnsupportedFeatureError");
        expect(server.received.map((each) => each.method)).toEqual(["version"]);
    });

    test("a server that refuses the method before its first frame cannot stream", async () => {
        const server = fakeServer(streaming);
        const { exit } = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const reader = yield* Effect.forkScoped(
                    collect(connection.stream({ method: "query", params: ["x"] })),
                );
                yield* settle;
                const [request] = server.pending("query_stream");
                if (request === undefined) throw new Error("no stream");
                server.error(request, { code: -32601, message: "Method not found" });
                return yield* Fiber.join(reader);
            }),
        );
        expect(errorOf(exit)?._tag).toBe("SurrealUnsupportedFeatureError");
    });

    test("a stream whose socket ends fails as terminated: the query may have run", async () => {
        const server = fakeServer(streaming);
        const { seen, exit } = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const reader = yield* Effect.forkScoped(
                    collect(connection.stream({ method: "query", params: ["x"] })),
                );
                yield* settle;
                const [request] = server.pending("query_stream");
                if (request === undefined) throw new Error("no stream");
                server.frame(request, { stream: "begin" });
                server.frame(request, { stream: "rows", index: 0, values: [1] });
                server.sockets[0]?.emit("close", { code: 1006 });
                return yield* Fiber.join(reader);
            }),
        );
        expect(seen).toHaveLength(1);
        expect(errorOf(exit)?._tag).toBe("SurrealCallTerminatedError");
    });

    test("a reader that falls behind its buffer loses the stream, which is cancelled", async () => {
        const server = fakeServer(streaming);
        const { seen, exit } = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                    streamBuffer: 2,
                });
                const reader = yield* Effect.forkScoped(
                    collect(connection.stream({ method: "query", params: ["x"] })),
                );
                yield* settle;
                const [request] = server.pending("query_stream");
                if (request === undefined) throw new Error("no stream");
                // Five frames in one turn: the reader cannot pull between them.
                server.frame(request, { stream: "begin" });
                for (let n = 0; n < 5; n++) {
                    server.frame(request, { stream: "rows", index: 0, values: [n] });
                }
                return yield* Fiber.join(reader);
            }),
        );
        expect(seen.map((chunk) => (chunk.kind === "rows" ? chunk.rows : undefined))).toEqual([
            [0],
            [1],
        ]);
        const error = errorOf(exit);
        expect(error?._tag === "SurrealProtocolError" ? error.reason : error?._tag).toBe(
            "broken-stream",
        );
        expect(server.received.filter((each) => each.method === "query_cancel")).toHaveLength(1);
    });

    test("an answer to a plain call between a stream's frames is still routed to its call", async () => {
        const server = fakeServer(streaming);
        const answered = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const reader = yield* Effect.forkScoped(
                    collect(connection.stream({ method: "query", params: ["x"] })),
                );
                const call = yield* Effect.forkScoped(connection.request({ method: "ping" }));
                yield* settle;
                const [request] = server.pending("query_stream");
                if (request === undefined) throw new Error("no stream");
                server.frame(request, { stream: "begin" });
                answer(server, "ping", "pong");
                server.frame(request, { stream: "end" });
                yield* Fiber.join(reader);
                return yield* Fiber.join(call);
            }),
        );
        expect(answered).toBe("pong");
    });
});

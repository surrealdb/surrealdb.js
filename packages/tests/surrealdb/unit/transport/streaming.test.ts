/**
 * Ported from `packages/tests/surrealdb/unit/streaming/engine.test.ts` of 2.2.2: streamed queries
 * through the WebSocket transport, against a scripted server under the test clock.
 *
 * 2.2.2 decided inside the engine whether a query was streamed: by the driver's `streaming`
 * option, whether it was in a transaction, and whether the caller asked. In 3.0 the caller
 * decides by what it calls: `request` is never streamed, and `stream`, which a program reaches
 * through `Capability.Streaming`, always asks to be. So 2.2.2's cases of "streaming turned off for
 * the driver" and "streams in spite of the driver being configured not to" are the first two
 * tests here, and its cases of a stream asked for are those of `stream`.
 *
 * Already covered elsewhere and not repeated: the chunks as the server sends them, `query_cancel`
 * once on its own socket, a server before 3.3, a stream whose socket ends, and a reader that falls
 * behind its buffer (`routing.test.ts`, "decision 20").
 */
import { describe, expect, test } from "bun:test";
import { Uuid } from "@surrealdb/sqon";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { LiveQueryId, type TransactionId } from "../../../../sdk/src/Brand.ts";
import {
    connect,
    open,
    type StreamChunk,
    type WebSocketConnection,
} from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "./clock.ts";
import { answer, type FakeServer, fakeServer, type Received } from "./fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";
const streaming = { version: "surrealdb-3.3.4" };
const once = Schedule.recurs(0);

const sent = (server: FakeServer, method: string): Array<Received> =>
    server.received.filter((request) => request.method === method);

/** Reads a stream to its end, and gives its chunks and how it ended. */
const collect = (stream: Stream.Stream<StreamChunk, { readonly _tag: string }>) =>
    Effect.gen(function* () {
        const seen: Array<StreamChunk> = [];
        const exit = yield* Effect.exit(
            Stream.runForEach(stream, (chunk) => Effect.sync(() => seen.push(chunk))),
        );
        return { seen, exit };
    });

const tagOf = (exit: Exit.Exit<unknown, { readonly _tag: string }>): string | undefined => {
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" ? found.value._tag : undefined;
};

/** The one pending streamed query of the server. */
const pendingStream = (server: FakeServer): Received => {
    const [request] = server.pending("query_stream");
    if (request === undefined) throw new Error("no stream");
    return request;
};

/** One whole statement of rows, as the server streams it. */
const rows = (server: FakeServer, request: Received, values: ReadonlyArray<unknown>): void => {
    server.frame(request, { stream: "begin" });
    server.frame(request, { stream: "rows", index: 0, values });
    server.frame(request, { stream: "finished", index: 0 });
    server.frame(request, { stream: "end" });
};

/** Connects to a server that streams, and runs `body` with the connection. */
const withStreaming = <A>(
    server: FakeServer,
    body: (connection: WebSocketConnection) => Effect.Effect<A, unknown, Scope.Scope>,
) =>
    run(
        Effect.gen(function* () {
            const connection = yield* connect(url, { dial: server.dial, reconnect: once });
            return yield* body(connection);
        }),
    );

// type assertion: a test stands in for the server's answer to `begin`, where a transaction's id is made
const transaction = new Uuid("0189a000-0000-7000-8000-000000000001").toString() as TransactionId;

describe("who decides what is streamed", () => {
    test("a query sent with request is never streamed, even to a server that streams", async () => {
        const server = fakeServer(streaming);
        const value = await withStreaming(server, (connection) =>
            Effect.gen(function* () {
                const fiber = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["SELECT * FROM x"] }),
                );
                yield* settle;
                answer(server, "query", [[1]]);
                return yield* Fiber.join(fiber);
            }),
        );
        expect(value).toEqual([[1]]);
        expect(sent(server, "query_stream")).toHaveLength(0);
    });

    test("a stream asked for in a transaction streams, and carries it; one outside carries none", async () => {
        const server = fakeServer(streaming);
        await withStreaming(server, (connection) =>
            Effect.gen(function* () {
                for (const txn of [transaction, undefined]) {
                    const reader = yield* Effect.forkScoped(
                        collect(
                            connection.stream({
                                method: "query",
                                params: ["SELECT * FROM x"],
                                ...(txn === undefined ? {} : { txn }),
                            }),
                        ),
                    );
                    yield* settle;
                    rows(server, pendingStream(server), [1]);
                    yield* Fiber.join(reader);
                }
            }),
        );
        const [inside, outside] = sent(server, "query_stream");
        expect(String(inside?.txn)).toBe(transaction);
        expect(outside?.txn).toBeUndefined();
    });
});

describe("a stream that is refused or fails", () => {
    test("refused for want of capacity: it fails with the server's error, is not buffered, and the next stream is asked for again", async () => {
        const server = fakeServer(streaming);
        const first = await withStreaming(server, (connection) =>
            Effect.gen(function* () {
                const reader = yield* Effect.forkScoped(
                    collect(connection.stream({ method: "query", params: ["SELECT 1"] })),
                );
                yield* settle;
                server.error(pendingStream(server), {
                    code: -32000,
                    message: "There are too many streams on this connection",
                    kind: "Internal",
                });
                const refused = yield* Fiber.join(reader);
                const next = yield* Effect.forkScoped(
                    collect(connection.stream({ method: "query", params: ["SELECT 2"] })),
                );
                yield* settle;
                rows(server, pendingStream(server), [2]);
                const after = yield* Fiber.join(next);
                return { refused, after };
            }),
        );
        expect(tagOf(first.refused.exit)).toBe("SurrealServerInternalError");
        expect(Exit.isSuccess(first.after.exit)).toBe(true);
        expect(sent(server, "query_stream")).toHaveLength(2);
        expect(sent(server, "query")).toHaveLength(0);
    });

    test("refused because the server cannot stream: no stream is asked for on that socket again", async () => {
        const server = fakeServer(streaming);
        const { first, second } = await withStreaming(server, (connection) =>
            Effect.gen(function* () {
                const reader = yield* Effect.forkScoped(
                    collect(connection.stream({ method: "query", params: ["SELECT 1"] })),
                );
                yield* settle;
                server.error(pendingStream(server), { code: -32601, message: "Method not found" });
                const first = yield* Fiber.join(reader);
                const second = yield* collect(
                    connection.stream({ method: "query", params: ["SELECT 2"] }),
                );
                return { first, second };
            }),
        );
        expect(tagOf(first.exit)).toBe("SurrealUnsupportedFeatureError");
        expect(tagOf(second.exit)).toBe("SurrealUnsupportedFeatureError");
        expect(sent(server, "query_stream")).toHaveLength(1);
        expect(sent(server, "query")).toHaveLength(0);
    });

    test("a stream that failed after its first frame is never sent again as a plain query", async () => {
        const server = fakeServer(streaming);
        const { exit } = await withStreaming(server, (connection) =>
            Effect.gen(function* () {
                const reader = yield* Effect.forkScoped(
                    collect(connection.stream({ method: "query", params: ["SELECT 1"] })),
                );
                yield* settle;
                const request = pendingStream(server);
                server.frame(request, { stream: "begin" });
                server.error(request, { code: -32000, message: "it broke", kind: "Internal" });
                return yield* Fiber.join(reader);
            }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(sent(server, "query")).toHaveLength(0);
        expect(sent(server, "query_stream")).toHaveLength(1);
    });

    test("an answer that is not a frame fails the stream", async () => {
        const server = fakeServer(streaming);
        const { exit } = await withStreaming(server, (connection) =>
            Effect.gen(function* () {
                const reader = yield* Effect.forkScoped(
                    collect(connection.stream({ method: "query", params: ["SELECT 1"] })),
                );
                yield* settle;
                server.result(pendingStream(server), [{ status: "OK", result: [1] }]);
                return yield* Fiber.join(reader);
            }),
        );
        expect(tagOf(exit)).toBe("SurrealProtocolError");
    });
});

describe("streams beside each other", () => {
    test("a long burst of frames arrives complete and in order", async () => {
        const server = fakeServer(streaming);
        const count = 2_000;
        const { seen } = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: once,
                    streamBuffer: count + 8,
                });
                const reader = yield* Effect.forkScoped(
                    collect(connection.stream({ method: "query", params: ["SELECT * FROM x"] })),
                );
                yield* settle;
                const request = pendingStream(server);
                server.frame(request, { stream: "begin" });
                for (let row = 0; row < count; row++) {
                    server.frame(request, { stream: "rows", index: 0, values: [row] });
                }
                server.frame(request, { stream: "finished", index: 0 });
                server.frame(request, { stream: "end" });
                return yield* Fiber.join(reader);
            }),
        );
        const values = seen.flatMap((chunk) => (chunk.kind === "rows" ? [...chunk.rows] : []));
        expect(values).toEqual(Array.from({ length: count }, (_, row) => row));
        const batches = seen.flatMap((chunk) => (chunk.kind === "rows" ? [chunk.batch] : []));
        expect(batches).toEqual(Array.from({ length: count }, (_, batch) => batch));
    });

    test("two streams on one connection keep their own frames, and each request its own id", async () => {
        const server = fakeServer(streaming);
        const [a, b] = await withStreaming(server, (connection) =>
            Effect.gen(function* () {
                const first = yield* Effect.forkScoped(
                    collect(connection.stream({ method: "query", params: ["SELECT 'a'"] })),
                );
                const second = yield* Effect.forkScoped(
                    collect(connection.stream({ method: "query", params: ["SELECT 'b'"] })),
                );
                yield* settle;
                const [ra, rb] = server.pending("query_stream");
                if (ra === undefined || rb === undefined) throw new Error("two streams");
                server.frame(ra, { stream: "begin" });
                server.frame(rb, { stream: "begin" });
                server.frame(rb, { stream: "rows", index: 0, values: ["b1"] });
                server.frame(ra, { stream: "rows", index: 0, values: ["a1"] });
                server.frame(rb, { stream: "finished", index: 0 });
                server.frame(ra, { stream: "finished", index: 0 });
                server.frame(ra, { stream: "end" });
                server.frame(rb, { stream: "end" });
                return [yield* Fiber.join(first), yield* Fiber.join(second)] as const;
            }),
        );
        const rowsOf = (seen: ReadonlyArray<StreamChunk>) =>
            seen.flatMap((chunk) => (chunk.kind === "rows" ? [...chunk.rows] : []));
        expect(rowsOf(a.seen)).toEqual(["a1"]);
        expect(rowsOf(b.seen)).toEqual(["b1"]);
        const ids = sent(server, "query_stream").map((request) => request.wireId);
        expect(new Set(ids).size).toBe(2);
    });

    test("a stream that ran to its end is not cancelled", async () => {
        const server = fakeServer(streaming);
        await withStreaming(server, (connection) =>
            Effect.gen(function* () {
                const reader = yield* Effect.forkScoped(
                    collect(connection.stream({ method: "query", params: ["SELECT 1"] })),
                );
                yield* settle;
                rows(server, pendingStream(server), [1]);
                yield* Fiber.join(reader);
                yield* settle;
            }),
        );
        expect(sent(server, "query_cancel")).toHaveLength(0);
    });

    test("a plain call and a live notification flow while a stream is open", async () => {
        const server = fakeServer(streaming);
        const live = "0189a000-0000-7000-8000-0000000000aa";
        const { answered, notified } = await withStreaming(server, (connection) =>
            Effect.gen(function* () {
                const reader = yield* Effect.forkScoped(
                    collect(connection.stream({ method: "query", params: ["SELECT 1"] })),
                );
                yield* settle;
                const request = pendingStream(server);
                server.frame(request, { stream: "begin" });
                const notifications = yield* Effect.forkScoped(
                    Stream.runCollect(Stream.take(connection.notifications(LiveQueryId(live)), 1)),
                );
                const call = yield* Effect.forkScoped(
                    connection.request({ method: "info", params: [] }),
                );
                yield* settle;
                answer(server, "info", "answered");
                const socket = server.sockets[0];
                if (socket !== undefined) server.notify(socket, live, "CREATE", { n: 1 });
                const answered = yield* Fiber.join(call);
                const notified = yield* Fiber.join(notifications);
                server.frame(request, { stream: "rows", index: 0, values: [1] });
                server.frame(request, { stream: "finished", index: 0 });
                server.frame(request, { stream: "end" });
                yield* Fiber.join(reader);
                return { answered, notified: [...notified] };
            }),
        );
        expect(answered).toBe("answered");
        expect(notified.map((each) => each.action)).toEqual(["CREATE"]);
    });
});

describe("a stream and the connection's end", () => {
    test("closing fails a stream in flight, and one asked for after is refused at once", async () => {
        const server = fakeServer(streaming);
        const { inFlight, after } = await run(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const connection = yield* Scope.provide(
                    connect(url, { dial: server.dial, reconnect: once }),
                    scope,
                );
                const reader = yield* Effect.forkScoped(
                    collect(connection.stream({ method: "query", params: ["SELECT 1"] })),
                );
                yield* settle;
                server.frame(pendingStream(server), { stream: "begin" });
                yield* Scope.close(scope, Exit.void);
                const inFlight = yield* Fiber.join(reader);
                const after = yield* collect(
                    connection.stream({ method: "query", params: ["SELECT 2"] }),
                );
                return { inFlight, after };
            }),
        );
        expect(tagOf(inFlight.exit)).toBe("SurrealCallTerminatedError");
        expect(tagOf(after.exit)).toBe("SurrealConnectionUnavailableError");
        expect(sent(server, "query_stream")).toHaveLength(1);
    });
});

describe("a streamed query is under its deadline", () => {
    const sentOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
        const found = Exit.findErrorOption(exit);
        return found._tag === "Some" &&
            typeof found.value === "object" &&
            found.value !== null &&
            "sent" in found.value
            ? found.value.sent
            : undefined;
    };

    test("a stream the server never ends fails at its timeout, as sent, and is cancelled", async () => {
        const server = fakeServer(streaming);
        const result = await withStreaming(server, (connection) =>
            Effect.gen(function* () {
                const reader = yield* Effect.forkScoped(
                    Effect.flatMap(
                        collect(
                            connection.stream(
                                { method: "query", params: ["SELECT * FROM x"] },
                                { timeout: "50 millis" },
                            ),
                        ),
                        (read) => Effect.map(Clock.currentTimeMillis, (at) => ({ ...read, at })),
                    ),
                );
                yield* settle;
                const request = pendingStream(server);
                server.frame(request, { stream: "begin" });
                server.frame(request, { stream: "rows", index: 0, values: [1] });
                yield* settle;
                yield* TestClock.adjust("1 hour");
                yield* settle;
                return yield* Fiber.join(reader);
            }),
        );
        expect(result.at).toBe(50);
        expect(result.seen).toHaveLength(1);
        expect(tagOf(result.exit)).toBe("SurrealTimeoutError");
        expect(sentOf(result.exit)).toBe(true);
        expect(sent(server, "query_cancel")).toHaveLength(1);
    });

    test("a stream that waited for a connection past its timeout fails unsent", async () => {
        const server = fakeServer({ version: undefined });
        const result = await run(
            Effect.gen(function* () {
                const connection = yield* open(url, {
                    dial: server.dial,
                    reconnect: Schedule.spaced("1 second"),
                });
                const reader = yield* Effect.forkScoped(
                    collect(
                        connection.stream(
                            { method: "query", params: ["SELECT * FROM x"] },
                            { timeout: "50 millis" },
                        ),
                    ),
                );
                yield* settle;
                yield* TestClock.adjust("50 millis");
                yield* settle;
                return yield* Fiber.join(reader);
            }),
        );
        expect(tagOf(result.exit)).toBe("SurrealTimeoutError");
        expect(sentOf(result.exit)).toBe(false);
        expect(sent(server, "query_stream")).toHaveLength(0);
    });

    test("the transport's `requestTimeout` bounds a stream that carries no timeout of its own", async () => {
        const server = fakeServer(streaming);
        const result = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: once,
                    requestTimeout: "1 second",
                });
                const reader = yield* Effect.forkScoped(
                    collect(connection.stream({ method: "query", params: ["SELECT * FROM x"] })),
                );
                yield* settle;
                yield* TestClock.adjust("1 second");
                yield* settle;
                return yield* Fiber.join(reader);
            }),
        );
        expect(tagOf(result.exit)).toBe("SurrealTimeoutError");
        expect(sentOf(result.exit)).toBe(true);
    });
});

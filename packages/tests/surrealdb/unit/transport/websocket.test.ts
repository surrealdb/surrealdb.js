/**
 * The WebSocket transport's supervisor, against a scripted server, under a test clock.
 *
 * Decisions 16, 17, 22, 23 and 24: what a type cannot prove about the order of a connection's
 * life. The faults named for the 2.x issues are in `fault.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { connect, open } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "./clock.ts";
import { answer, fakeServer } from "./fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";

/** A reconnect schedule without jitter, so the clock can be stepped to the next attempt. */
const everySecond = Schedule.spaced("1 second");

const errorTag = (exit: Exit.Exit<unknown, { readonly _tag: string }>): string | undefined => {
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" ? found.value._tag : undefined;
};

describe("decision 23: starting", () => {
    test("connect returns once the first connection is ready, and a call goes through", async () => {
        const server = fakeServer();
        const answer = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                expect(yield* connection.status.current).toBe("connected");
                const fiber = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["RETURN 1"] }),
                );
                yield* settle;
                const [query] = server.pending("query");
                if (query !== undefined) server.result(query, [1]);
                return yield* Fiber.join(fiber);
            }),
        );
        expect(answer).toEqual([1]);
        // The ladder offered `cbor.2, cbor` first, and the server took it.
        expect(server.sockets.map((socket) => socket.offer)).toEqual([["cbor.2", "cbor"]]);
    });

    test("a failed dial follows the schedule; when it gives up, connect fails with the count", async () => {
        const server = fakeServer({ sockets: () => "refuse" });
        const exit = await run(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(
                        connect(url, {
                            dial: server.dial,

                            reconnect: Schedule.spaced("1 second").pipe(
                                Schedule.upTo({ times: 2 }),
                            ),
                        }),
                    ),
                );
                yield* settle;
                yield* TestClock.adjust("1 second");
                yield* settle;
                yield* TestClock.adjust("1 second");
                yield* settle;
                return yield* Fiber.join(fiber);
            }),
        );
        expect(errorTag(exit)).toBe("SurrealConnectError");
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" && "attempts" in found.value && found.value.attempts).toBe(3);
        // Each attempt walked the ladder: two sockets each, all let go of.
        expect(server.sockets).toHaveLength(6);
        expect(server.sockets.every((socket) => socket.listening === 0)).toBe(true);
    });

    test("an unsupported server version fails at once and is not retried", async () => {
        const server = fakeServer({ version: "surrealdb-1.5.0" });
        const exit = await run(
            Effect.exit(connect(url, { dial: server.dial, reconnect: everySecond })),
        );
        expect(errorTag(exit)).toBe("SurrealUnsupportedVersionError");
        expect(server.sockets).toHaveLength(1);
        expect(server.sockets[0]?.listening).toBe(0);
    });

    test("open returns at once and calls wait for the first connection", async () => {
        const server = fakeServer({ sockets: () => "manual" });
        await run(
            Effect.gen(function* () {
                const connection = yield* open(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                expect(yield* connection.status.current).toBe("connecting");
                const fiber = yield* Effect.forkScoped(connection.request({ method: "ping" }));
                yield* settle;
                expect(server.pending("ping")).toHaveLength(0);
                server.sockets[0]?.accept("cbor");
                yield* settle;
                const [ping] = server.pending("ping");
                expect(ping).toBeDefined();
                if (ping !== undefined) server.result(ping, null);
                yield* Fiber.join(fiber);
            }),
        );
    });
});

describe("decision 24: restoring sessions before calls are released", () => {
    test("what a session selected and set is restored on each new socket before the calls that waited", async () => {
        const server = fakeServer();
        await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                for (const request of [
                    { method: "use", params: ["ns", "db"] },
                    { method: "let", params: ["name", "value"] },
                ] as const) {
                    const fiber = yield* Effect.forkScoped(connection.request(request));
                    yield* settle;
                    answer(server, request.method, null);
                    yield* Fiber.join(fiber);
                }
                for (let drop = 0; drop < 2; drop++) {
                    server.sockets[drop]?.emit("close", { code: 1006 });
                    const fiber = yield* Effect.forkScoped(
                        connection.request({ method: "query", params: [`RETURN ${drop}`] }),
                    );
                    yield* settle;
                    yield* TestClock.adjust("1 second");
                    yield* settle;
                    answer(server, "use", null);
                    yield* settle;
                    answer(server, "let", null);
                    yield* settle;
                    answer(server, "query", drop);
                    expect(yield* Fiber.join(fiber)).toBe(drop);
                }
            }),
        );
        const onEach = server.sockets.map((socket) =>
            server.received
                .filter((request) => request.socket === socket)
                .map((request) => `${request.method} ${JSON.stringify(request.params ?? [])}`),
        );
        expect(onEach).toEqual([
            ["version []", 'use ["ns","db"]', 'let ["name","value"]'],
            ["version []", 'use ["ns","db"]', 'let ["name","value"]', 'query ["RETURN 0"]'],
            ["version []", 'use ["ns","db"]', 'let ["name","value"]', 'query ["RETURN 1"]'],
        ]);
    });
});

describe("decision 22: closing", () => {
    test("a written call is terminated, a waiting one is unavailable, a later one fails at once", async () => {
        const server = fakeServer();
        const results = await run(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const connection = yield* Scope.provide(
                    connect(url, { dial: server.dial, reconnect: everySecond }),
                    scope,
                );
                const written = yield* Effect.forkScoped(
                    Effect.exit(connection.request({ method: "query", params: ["SLEEP 1s"] })),
                );
                yield* settle;
                yield* Scope.close(scope, Exit.void);
                const after = yield* Effect.exit(connection.request({ method: "ping" }));
                return {
                    written: yield* Fiber.join(written),
                    after,
                    status: yield* connection.status.current,
                };
            }),
        );
        expect(errorTag(results.written)).toBe("SurrealCallTerminatedError");
        const found = Exit.findErrorOption(results.written);
        expect(found._tag === "Some" && "reason" in found.value && found.value.reason).toBe(
            "closed",
        );
        expect(errorTag(results.after)).toBe("SurrealConnectionUnavailableError");
        expect(results.status).toBe("closed");
        expect(server.sockets.every((socket) => socket.listening === 0)).toBe(true);
    });

    test("closing while connecting fails a waiting call as unavailable, and nothing dials again", async () => {
        const server = fakeServer({ sockets: () => "refuse" });
        const results = await run(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const connection = yield* Scope.provide(
                    open(url, {
                        dial: server.dial,
                        reconnect: everySecond,
                    }),
                    scope,
                );
                const waiting = yield* Effect.forkScoped(
                    Effect.exit(connection.request({ method: "ping" })),
                );
                yield* settle;
                yield* Scope.close(scope, Exit.void);
                const dialled = server.sockets.length;
                // No loop is left to dial again, however long the clock runs.
                yield* TestClock.adjust("1 hour");
                yield* settle;
                return {
                    waiting: yield* Fiber.join(waiting),
                    dialled,
                    after: server.sockets.length,
                };
            }),
        );
        expect(errorTag(results.waiting)).toBe("SurrealConnectionUnavailableError");
        expect(results.after).toBe(results.dialled);
    });
});

describe("decision 17: nothing written is written again", () => {
    test("a call written to a socket that drops fails as sent, and is never written to the next", async () => {
        const server = fakeServer();
        const exit = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(connection.request({ method: "query", params: ["CREATE x"] })),
                );
                yield* settle;
                server.sockets[0]?.emit("close", { code: 1006 });
                const exit = yield* Fiber.join(fiber);
                yield* TestClock.adjust("1 second");
                yield* settle;
                expect(server.sockets).toHaveLength(2);
                return exit;
            }),
        );
        expect(errorTag(exit)).toBe("SurrealCallTerminatedError");
        expect(server.received.filter((request) => request.method === "query")).toHaveLength(1);
    });

    test("with resendPending, the call waits for the next socket, is written to it, and its answer there is the answer", async () => {
        const server = fakeServer();
        const answer = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                    resendPending: true,
                });
                const fiber = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["CREATE x"] }),
                );
                yield* settle;
                server.sockets[0]?.emit("close", { code: 1006 });
                yield* settle;
                expect(fiber.pollUnsafe()).toBeUndefined();
                yield* TestClock.adjust("1 second");
                yield* settle;
                expect(server.sockets).toHaveLength(2);
                const [, again] = server.pending("query");
                if (again === undefined) throw new Error("not written again");
                server.result(again, ["created"]);
                return yield* Fiber.join(fiber);
            }),
        );
        expect(answer).toEqual(["created"]);
        expect(server.received.filter((request) => request.method === "query")).toHaveLength(2);
    });

    test("with resendPending, a call held for the next socket fails as terminated when the client closes", async () => {
        const server = fakeServer();
        const exit = await run(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const connection = yield* Scope.provide(
                    connect(url, {
                        dial: server.dial,
                        reconnect: everySecond,
                        resendPending: true,
                    }),
                    scope,
                );
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(connection.request({ method: "query", params: ["CREATE x"] })),
                );
                yield* settle;
                server.sockets[0]?.emit("close", { code: 1006 });
                yield* settle;
                yield* Scope.close(scope, Exit.void);
                return yield* Fiber.join(fiber);
            }),
        );
        expect(errorTag(exit)).toBe("SurrealCallTerminatedError");
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" ? found.value : undefined).toMatchObject({ reason: "closed" });
    });
});

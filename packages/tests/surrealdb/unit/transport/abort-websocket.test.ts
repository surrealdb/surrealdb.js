/**
 * Ported from `packages/tests/surrealdb/unit/abort/websocket.test.ts` of 2.2.2: giving up on a
 * call over WebSocket.
 *
 * 2.2.2 gives up through an `AbortSignal` and rejects with its reason. 3.0 has no signal: a call
 * is an Effect, and giving up on it is interrupting its fiber, or a timeout, which says whether
 * the call was sent (`fault.test.ts`, "#753"). Interruption abandons and does not undo (decision
 * 20): a call that was written stays written, and only a streamed query is told to stop.
 *
 * Three cases of 2.2.2 have nothing left to test. "Signals are not held on to once a call has
 * ended" and "signals are released when the connection takes the call down" were about the
 * listeners a signal held; 3.0 holds none, and a registered call is always withdrawn, by
 * `Effect.acquireUseRelease` (`fault.test.ts`, "decision 19"). "An abandon hook which throws"
 * was about a hook an engine could give; 3.0's cancel of a stream is the connection's own call.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { connect, open } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "./clock.ts";
import { answer, type FakeServer, fakeServer } from "./fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";
const once = Schedule.recurs(0);

const sent = (server: FakeServer, method: string): number =>
    server.received.filter((request) => request.method === method).length;

describe("giving up on a call over WebSocket", () => {
    test("a call that is not interrupted is answered as before", async () => {
        const server = fakeServer();
        const value = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, { dial: server.dial, reconnect: once });
                const fiber = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["RETURN 1"] }),
                );
                yield* settle;
                answer(server, "query", [1]);
                return yield* Fiber.join(fiber);
            }),
        );
        expect(value).toEqual([1]);
    });

    test("a call interrupted while it waits for a connection is never sent", async () => {
        // The server does not answer `version` until told, so the call waits for the handshake.
        const server = fakeServer({ version: undefined });
        await run(
            Effect.gen(function* () {
                const connection = yield* open(url, { dial: server.dial, reconnect: once });
                const fiber = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["RETURN 1"] }),
                );
                yield* settle;
                yield* Fiber.interrupt(fiber);
                answer(server, "version", "surrealdb-2.2.2");
                yield* settle;
                // Ready now, with nothing pending: a call made after it is the first one sent.
                const next = yield* Effect.forkScoped(
                    connection.request({ method: "info", params: [] }),
                );
                yield* settle;
                answer(server, "info", null);
                yield* Fiber.join(next);
            }),
        );
        expect(sent(server, "query")).toBe(0);
        expect(sent(server, "info")).toBe(1);
    });

    test("interrupting a call in flight ends its fiber interrupted; the call was sent all the same", async () => {
        const server = fakeServer();
        const exits = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, { dial: server.dial, reconnect: once });
                const exits: Array<Exit.Exit<unknown, unknown>> = [];
                for (let call = 0; call < 3; call++) {
                    const fiber = yield* Effect.forkScoped(
                        connection.request({ method: "query", params: [`RETURN ${call}`] }),
                    );
                    yield* settle;
                    yield* Fiber.interrupt(fiber);
                    exits.push(yield* Fiber.await(fiber));
                }
                return exits;
            }),
        );
        expect(exits.every((exit) => Exit.hasInterrupts(exit))).toBe(true);
        // Nothing is withheld: only the waiting is given up.
        expect(sent(server, "query")).toBe(3);
    });

    test("a streamed read interrupted in flight is cancelled on the server, once", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.0" });
        await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, { dial: server.dial, reconnect: once });
                const reader = yield* Effect.forkScoped(
                    Stream.runDrain(
                        connection.stream({ method: "query", params: ["SELECT * FROM slow"] }),
                    ),
                );
                yield* settle;
                yield* Fiber.interrupt(reader);
                yield* settle;
            }),
        );
        expect(sent(server, "query_stream")).toBe(1);
        expect(sent(server, "query_cancel")).toBe(1);
    });

    test("an interrupted call is forgotten: a reconnect does not send it again", async () => {
        const server = fakeServer();
        await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: Schedule.spaced("1 second"),
                });
                const abandoned = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["RETURN 'abandoned'"] }),
                );
                const kept = yield* Effect.forkScoped(
                    Effect.exit(connection.request({ method: "info", params: [] })),
                );
                yield* settle;
                yield* Fiber.interrupt(abandoned);
                // The socket drops, and the next one is dialled.
                server.sockets[0]?.emit("close", { code: 1006 });
                yield* settle;
                yield* TestClock.adjust("1 second");
                yield* settle;
                yield* Fiber.join(kept);
            }),
        );
        // Each was written once, to the first socket, and neither again: a written call is never
        // repeated (decision 17), and the abandoned one is not even waiting.
        expect(sent(server, "query")).toBe(1);
        expect(sent(server, "info")).toBe(1);
        expect(server.sockets.length).toBeGreaterThan(1);
    });

    test("an answer that arrives after the interruption is ignored, and the connection is as good", async () => {
        const server = fakeServer();
        const value = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, { dial: server.dial, reconnect: once });
                const first = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["RETURN 1"] }),
                );
                yield* settle;
                yield* Fiber.interrupt(first);
                const [late] = server.pending("query");
                // The answer, and then a failure for the same id, as a server that carried on
                // might send.
                if (late !== undefined) {
                    server.result(late, "late");
                    server.error(late, { code: -32000, message: "late" });
                }
                yield* settle;
                const next = yield* Effect.forkScoped(
                    connection.request({ method: "info", params: [] }),
                );
                yield* settle;
                answer(server, "info", "still working");
                return yield* Fiber.join(next);
            }),
        );
        expect(value).toBe("still working");
        expect(server.sockets).toHaveLength(1);
    });

    test("a late answer does not disturb the call that came after it", async () => {
        const server = fakeServer();
        const value = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, { dial: server.dial, reconnect: once });
                const first = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["RETURN 1"] }),
                );
                yield* settle;
                yield* Fiber.interrupt(first);
                const second = yield* Effect.forkScoped(
                    connection.request({ method: "info", params: [] }),
                );
                yield* settle;
                const [early] = server.pending("query");
                const [later] = server.pending("info");
                if (early !== undefined) server.result(early, "meant for the first");
                if (later !== undefined) server.result(later, "meant for the second");
                return yield* Fiber.join(second);
            }),
        );
        expect(value).toBe("meant for the second");
    });

    test("a request that cannot be framed is not sent, and leaves nothing waiting", async () => {
        const server = fakeServer();
        const { refused, value } = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, { dial: server.dial, reconnect: once });
                const refused = yield* Effect.exit(
                    connection.request({ method: "query", params: [Symbol("no wire form")] }),
                );
                const next = yield* Effect.forkScoped(
                    connection.request({ method: "info", params: [] }),
                );
                yield* settle;
                answer(server, "info", "next");
                return { refused, value: yield* Fiber.join(next) };
            }),
        );
        const found = Exit.findErrorOption(refused);
        expect(found._tag === "Some" ? found.value._tag : undefined).toBe("SurrealEncodeError");
        expect(sent(server, "query")).toBe(0);
        expect(value).toBe("next");
    });
});

/**
 * Fault tests of interruption over the WebSocket transport, under a test clock, against the
 * transport's scripted server. Decision 20: interrupting a call stops the wait and does not undo
 * anything. The server carries on, its late answer settles nothing, and a call that was never
 * written is withdrawn and never written. A timeout is one kind of interruption, which the
 * transport's own fault tests cover (#753, decision 19). These interrupt the caller's fiber.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as TestClock from "effect/testing/TestClock";
import { connect, open } from "../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "../unit/transport/clock.ts";
import { fakeServer } from "../unit/transport/fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";
const everySecond = Schedule.spaced("1 second");

describe("decision 20: interruption abandons a written call, and does not undo it", () => {
    test("the server's late answer settles nothing, the socket stays, and the next call is answered", async () => {
        const server = fakeServer();
        const [interrupted, next] = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const slow = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["SLEEP 1m"] }),
                );
                yield* settle;
                const [written] = server.pending("query");
                expect(written).toBeDefined();
                yield* Fiber.interrupt(slow);
                const interrupted = yield* Fiber.await(slow);
                // The server carries on and answers after the caller has gone.
                if (written !== undefined) server.result(written, "late");
                yield* settle;
                const nextFiber = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["RETURN 1"] }),
                );
                yield* settle;
                const [pending] = server.pending("query");
                if (pending !== undefined) server.result(pending, 1);
                return [interrupted, yield* Fiber.join(nextFiber)] as const;
            }),
        );
        expect(Exit.hasInterrupts(interrupted)).toBe(true);
        expect(next).toBe(1);
        // One socket throughout, and nothing was sent to undo the abandoned call: only a streamed
        // query is told to stop.
        expect(server.sockets).toHaveLength(1);
        expect(server.received.map((request) => request.method)).toEqual([
            "version",
            "query",
            "query",
        ]);
    });
});

describe("decision 20: interruption withdraws a call that was never written", () => {
    test("a call interrupted while it waits for a connection is never written to the socket that opens", async () => {
        const server = fakeServer({ sockets: () => "manual" });
        const methods = await run(
            Effect.gen(function* () {
                const connection = yield* open(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const waiting = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["CREATE person"] }),
                );
                yield* settle;
                yield* Fiber.interrupt(waiting);
                server.sockets[0]?.accept();
                yield* settle;
                expect(yield* connection.status.current).toBe("connected");
                const after = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["RETURN 2"] }),
                );
                yield* settle;
                const [pending] = server.pending("query");
                if (pending !== undefined) server.result(pending, 2);
                expect(yield* Fiber.join(after)).toBe(2);
                return server.received.map((request) =>
                    request.method === "query" ? request.params : request.method,
                );
            }),
        );
        expect(methods).toEqual(["version", ["RETURN 2"]]);
    });

    test("a call interrupted while the connection is reconnecting is not written to the next socket", async () => {
        const server = fakeServer({
            sockets: (index) => (index === 0 ? { open: "cbor" } : "manual"),
        });
        const queries = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                server.sockets[0]?.emit("close", { code: 1006 });
                yield* settle;
                const waiting = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["CREATE person"] }),
                );
                yield* settle;
                yield* Fiber.interrupt(waiting);
                yield* TestClock.adjust("1 second");
                yield* settle;
                server.sockets[1]?.accept();
                yield* settle;
                expect(yield* connection.status.current).toBe("connected");
                return server.received.filter((request) => request.method === "query");
            }),
        );
        expect(queries).toHaveLength(0);
    });
});

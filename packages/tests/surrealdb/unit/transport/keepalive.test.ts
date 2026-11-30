/**
 * Ported from `packages/tests/surrealdb/unit/keepalive.test.ts` of 2.2.2: the WebSocket
 * heartbeat, against a scripted server under the test clock.
 *
 * 2.2.2's `pingInterval` and `pongTimeout`, given to the driver or to `connect`, are one option in
 * 3.0: `heartbeat` of `WebSocketTransport.layer`, so the two cases of 2.2.2 that configure it are
 * one here. The heartbeat's policy itself is the connection's (`unit/machine/heartbeat.test.ts`);
 * these tests run it through the transport, from the socket's open.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as TestClock from "effect/testing/TestClock";
import { connect, type WebSocketOptions } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "./clock.ts";
import { type FakeServer, fakeServer } from "./fake-server.ts";
import type { FakeSocket } from "./fake-socket.ts";

const url = "ws://127.0.0.1:8000/rpc";

/** Advances the clock, and lets what it woke run. */
const advance = (millis: number) => Effect.andThen(TestClock.adjust(`${millis} millis`), settle);

const pings = (server: FakeServer): number =>
    server.received.filter((request) => request.method === "ping").length;

const answerPings = (server: FakeServer): void => {
    for (const ping of server.pending("ping")) server.result(ping, null);
};

const closed = (socket: FakeSocket | undefined): boolean => (socket?.closes ?? 0) > 0;

/** Connects once, never dials again, and runs `body` with the server and its first socket. */
const withConnection = (
    body: (server: FakeServer, socket: FakeSocket | undefined) => Effect.Effect<void>,
    options: Omit<WebSocketOptions, "dial" | "reconnect"> = {},
) => {
    const server = fakeServer();
    return run(
        Effect.gen(function* () {
            yield* connect(url, { dial: server.dial, reconnect: Schedule.recurs(0), ...options });
            yield* body(server, server.sockets[0]);
        }),
    );
};

describe("the WebSocket heartbeat", () => {
    test("sends a ping every 30 seconds by default", () =>
        withConnection((server) =>
            Effect.gen(function* () {
                expect(pings(server)).toBe(0);
                yield* advance(30_000);
                expect(pings(server)).toBe(1);
                answerPings(server);
                yield* settle;
                yield* advance(30_000);
                expect(pings(server)).toBe(2);
            }),
        ));

    test("stays connected when the pongs arrive", () =>
        withConnection((server, socket) =>
            Effect.gen(function* () {
                for (let cycle = 0; cycle < 3; cycle++) {
                    yield* advance(30_000);
                    answerPings(server);
                    yield* settle;
                    expect(closed(socket)).toBe(false);
                }
                expect(pings(server)).toBe(3);
            }),
        ));

    test("closes the socket when no pong comes within the default 10 seconds", () =>
        withConnection((server, socket) =>
            Effect.gen(function* () {
                yield* advance(30_000);
                expect(pings(server)).toBe(1);
                yield* advance(9_000);
                expect(closed(socket)).toBe(false);
                yield* advance(1_000);
                expect(closed(socket)).toBe(true);
            }),
        ));

    test("does not send another ping while it still waits for a pong", () =>
        withConnection(
            (server, socket) =>
                Effect.gen(function* () {
                    yield* advance(5_000);
                    expect(pings(server)).toBe(1);
                    // The interval passes again while the first ping waits.
                    yield* advance(5_000);
                    expect(pings(server)).toBe(1);
                    expect(closed(socket)).toBe(false);
                    // Twelve seconds after the first ping, it has timed out.
                    yield* advance(7_000);
                    expect(closed(socket)).toBe(true);
                }),
            { heartbeat: { interval: "5 seconds", timeout: "12 seconds" } },
        ));

    test("the interval and the timeout are the heartbeat option's", () =>
        withConnection(
            (server, socket) =>
                Effect.gen(function* () {
                    yield* advance(3_000);
                    expect(pings(server)).toBe(1);
                    expect(closed(socket)).toBe(false);
                    yield* advance(2_000);
                    expect(closed(socket)).toBe(true);
                }),
            { heartbeat: { interval: "3 seconds", timeout: "2 seconds" } },
        ));

    test("a server's protocol ping shows the socket alive, so a late pong does not end it", () =>
        withConnection((server, socket) =>
            Effect.gen(function* () {
                yield* advance(30_000);
                expect(pings(server)).toBe(1);
                yield* advance(8_000);
                expect(closed(socket)).toBe(false);
                socket?.emit("ping");
                // Thirteen seconds after the client's ping: without the server's, it would have
                // timed out at ten.
                yield* advance(5_000);
                expect(closed(socket)).toBe(false);
            }),
        ));
});

/**
 * `heartbeat.interval` and `heartbeat.timeout` (2.2.2's `pingInterval` and `pongTimeout`), each
 * read as its own: the first ping comes at the interval and not before, each answered ping is
 * followed by the next an interval later, and an unanswered one ends the socket at the timeout.
 * The interval and the timeout differ, so one read in place of the other fails a case.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as TestClock from "effect/testing/TestClock";
import { connect } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "../transport/clock.ts";
import { type FakeServer, fakeServer } from "../transport/fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";

const advance = (millis: number) => Effect.andThen(TestClock.adjust(`${millis} millis`), settle);

const pings = (server: FakeServer): number =>
    server.received.filter((request) => request.method === "ping").length;

const heartbeat = { interval: "5 seconds", timeout: "2 seconds" } as const;

describe("the heartbeat's two lengths", () => {
    test("the first ping comes at the interval, not before, and the next an interval after", async () => {
        const server = fakeServer();
        const seen = await run(
            Effect.gen(function* () {
                yield* connect(url, {
                    dial: server.dial,
                    reconnect: Schedule.recurs(0),
                    heartbeat,
                });
                const seen: Array<number> = [];
                yield* advance(4_999);
                seen.push(pings(server));
                yield* advance(1);
                seen.push(pings(server));
                for (const ping of server.pending("ping")) server.result(ping, null);
                yield* settle;
                yield* advance(4_999);
                seen.push(pings(server));
                yield* advance(1);
                seen.push(pings(server));
                return seen;
            }),
        );
        expect(seen).toEqual([0, 1, 1, 2]);
    });

    test("an unanswered ping ends the socket at the timeout, not before", async () => {
        const server = fakeServer();
        const closes = await run(
            Effect.gen(function* () {
                yield* connect(url, {
                    dial: server.dial,
                    reconnect: Schedule.recurs(0),
                    heartbeat,
                });
                const closes: Array<number> = [];
                yield* advance(5_000);
                yield* advance(1_999);
                closes.push(server.sockets[0]?.closes ?? 0);
                yield* advance(1);
                closes.push(server.sockets[0]?.closes ?? 0);
                return closes;
            }),
        );
        expect(closes[0]).toBe(0);
        expect(closes[1]).toBeGreaterThan(0);
    });
});

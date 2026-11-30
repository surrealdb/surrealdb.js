/**
 * The 2.x tests of the WebSocket keepalive (`packages/tests/surrealdb/unit/keepalive.test.ts`),
 * ported onto the whole connection. Each test keeps its 2.x name. The 2.x engine ran its own
 * timers under a fake clock; the connection sets none, and asks to be woken with `wake-at`, so
 * the scripted driver (`drive.ts`) is the clock: it ticks at each wake as time moves on.
 *
 * Where 2.x set the lengths through `DriverOptions` or the connection's state, the connection is
 * given its `heartbeat`. How the transport's options reach it is the transport's (its option
 * `heartbeat` in `transport/WebSocket.ts`).
 */
import { describe, expect, test } from "bun:test";
import { type Connection, withConnection } from "@surrealdb/connection";
import { Driver, heartbeat, options, query } from "./drive.ts";

/** A test body with a connected driver, made by `withConnection`. */
const connected =
    (body: <Owner>(driver: Driver<Owner>) => void, config = options()) =>
    (): void =>
        withConnection(config, <Owner>(connection: Connection<Owner>) => {
            const driver = new Driver(connection);
            driver.connect();
            body(driver);
        });

/** Answers every ping the driver has sent and not had answered. */
const answerPings = <Owner>(driver: Driver<Owner>, answered: Set<string>): void => {
    for (const ping of driver.requestsFor("ping")) {
        if (answered.has(ping.id)) continue;
        answered.add(ping.id);
        driver.respond({ id: ping.id, result: null });
    }
};

const isOpen = <Owner>(driver: Driver<Owner>): boolean => driver.connection.state.phase === "ready";

describe("WebSocket keepalive ping-pong", () => {
    test(
        "sends a ping every 30 seconds by default",
        connected((driver) => {
            expect(driver.requestsFor("ping")).toHaveLength(0);
            driver.advance(30_000);
            expect(driver.requestsFor("ping")).toHaveLength(1);
            answerPings(driver, new Set());
            driver.advance(30_000);
            expect(driver.requestsFor("ping")).toHaveLength(2);
        }),
    );

    test(
        "stays connected when pong responses arrive",
        connected((driver) => {
            const answered = new Set<string>();
            for (let beat = 0; beat < 3; beat++) {
                driver.advance(30_000);
                answerPings(driver, answered);
                expect(isOpen(driver)).toBe(true);
            }
            expect(driver.requestsFor("ping")).toHaveLength(3);
            expect(driver.closed).toEqual([]);
        }),
    );

    test(
        "closes socket when pong response is not received within default 10s timeout",
        connected((driver) => {
            const generation = driver.generation;
            const user = driver.call(query);
            driver.advance(30_000);
            expect(driver.requestsFor("ping")).toHaveLength(1);
            driver.advance(9_000);
            expect(isOpen(driver)).toBe(true);
            driver.advance(1_000);
            expect(driver.closed).toEqual([{ generation, reason: "pong-timeout" }]);
            expect(driver.connection.state.phase).toBe("connecting");
            // What was written to the dead socket ends with it, and is never sent again.
            expect(driver.outcomes.get(user)).toEqual({
                kind: "terminated",
                sent: true,
                reason: "disconnected",
            });
        }),
    );

    test(
        "does not send another ping while still awaiting a pong",
        connected(
            (driver) => {
                const generation = driver.generation;
                driver.advance(5_000);
                expect(driver.requestsFor("ping")).toHaveLength(1);
                driver.advance(5_000);
                expect(driver.requestsFor("ping")).toHaveLength(1);
                expect(isOpen(driver)).toBe(true);
                driver.advance(7_000);
                expect(driver.closed).toEqual([{ generation, reason: "pong-timeout" }]);
            },
            options(heartbeat(5_000, 12_000)),
        ),
    );

    test(
        "allows pingInterval and pongTimeout to be configured via DriverOptions",
        connected(
            (driver) => {
                driver.advance(3_000);
                expect(driver.requestsFor("ping")).toHaveLength(1);
                expect(isOpen(driver)).toBe(true);
                driver.advance(2_000);
                expect(driver.closed.map((each) => each.reason)).toEqual(["pong-timeout"]);
            },
            options(heartbeat(3_000, 2_000)),
        ),
    );

    test(
        "allows pingInterval and pongTimeout to be configured via ConnectOptions / state",
        connected(
            (driver) => {
                driver.advance(2_000);
                expect(driver.requestsFor("ping")).toHaveLength(1);
                expect(isOpen(driver)).toBe(true);
                driver.advance(1_000);
                expect(driver.closed.map((each) => each.reason)).toEqual(["pong-timeout"]);
            },
            options(heartbeat(2_000, 1_000)),
        ),
    );

    test(
        "server protocol ping clears pong timeout and maintains connection",
        connected((driver) => {
            driver.advance(30_000);
            expect(driver.requestsFor("ping")).toHaveLength(1);
            driver.advance(8_000);
            expect(isOpen(driver)).toBe(true);
            driver.serverPing();
            driver.advance(5_000);
            expect(isOpen(driver)).toBe(true);
            expect(driver.closed).toEqual([]);
        }),
    );

    test(
        "a new socket starts its own beat, and no ping of the old one is answered on it",
        connected((driver) => {
            driver.advance(30_000);
            const [old] = driver.requestsFor("ping");
            if (old === undefined) throw new Error("no ping");
            driver.drop();
            driver.advance(1_000);
            driver.connect();
            // The old socket's ping is unknown on the new one.
            expect(driver.respond({ id: old.id, result: null })).toEqual({
                accepted: false,
                ignored: "unknown-call",
            });
            driver.advance(29_999);
            expect(driver.requestsFor("ping")).toHaveLength(1);
            driver.advance(1);
            expect(driver.requestsFor("ping")).toHaveLength(2);
        }),
    );
});

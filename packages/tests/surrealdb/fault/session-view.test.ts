/**
 * N03 through the whole client: `Surreal.layer` over a WebSocket transport on a scripted server,
 * under a test clock. The transport is the one owner of what a session is. When a restore after a
 * reconnect drops a variable the server refused, the client shows what the transport holds: the
 * variable is gone from `variables`, and a fork does not set it again. A watcher of `tokens` is
 * told of the token a restore signed in with (ruling 4).
 */

/** A JWT whose expiry is `exp` seconds after the test clock's start. */
const jwt = (exp: number): string => {
    const part = (value: unknown) =>
        btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    return `${part({ alg: "none" })}.${part({ exp })}.signature`;
};

import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { AccessToken } from "../../../sdk/src/Brand.ts";
import { Auth } from "../../../sdk/src/Session.ts";
import { Surreal } from "../../../sdk/src/Surreal.ts";
import { WebSocketTransport } from "../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "../unit/transport/clock.ts";
import { answer, fakeServer } from "../unit/transport/fake-server.ts";

describe("N03: the client shows the session its transport holds", () => {
    test("a variable a restore dropped is not shown, and a fork does not set it", async () => {
        const server = fakeServer({ version: "surrealdb-3.0.0" });
        const seen = await run(
            Effect.gen(function* () {
                const client = Layer.provideMerge(
                    Surreal.layer(),
                    WebSocketTransport.layer("ws://127.0.0.1:8000/rpc", {
                        dial: server.dial,
                        reconnect: Schedule.spaced("1 second"),
                    }),
                );
                return yield* Effect.provide(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const set = yield* Effect.forkScoped(db.set("who", "ada"));
                        yield* settle;
                        answer(server, "let", null);
                        yield* Fiber.join(set);
                        const before = yield* db.variables;
                        // The socket drops; the next one refuses the restore's `let`.
                        server.sockets[0]?.emit("close", { code: 1006 });
                        yield* settle;
                        yield* TestClock.adjust("1 second");
                        yield* settle;
                        for (const refused of server.pending("let")) {
                            server.error(refused, {
                                code: -32000,
                                message: "Cannot set protected variable",
                            });
                        }
                        yield* settle;
                        const after = yield* db.variables;
                        const forking = yield* Effect.forkScoped(db.fork);
                        yield* settle;
                        answer(server, "attach", null);
                        yield* settle;
                        const forkLets = server.pending("let").map((each) => each.params);
                        yield* Fiber.interrupt(forking);
                        return { before, after, forkLets };
                    }),
                    client,
                );
            }),
        );
        expect(seen.before).toEqual({ who: "ada" });
        expect(seen.after).toEqual({});
        expect(seen.forkLets).toEqual([]);
    });

    test("a watcher of tokens is told of the token a restore signed in with", async () => {
        const server = fakeServer({ version: "surrealdb-3.0.0" });
        const provider = Effect.succeed({ username: "root", password: Redacted.make("secret") });
        const first = jwt(30);
        const renewed = jwt(3600);
        const seen = await run(
            Effect.gen(function* () {
                const client = Layer.provideMerge(
                    Surreal.layer({ auth: Auth.provider(provider) }),
                    WebSocketTransport.layer("ws://127.0.0.1:8000/rpc", {
                        dial: server.dial,
                        reconnect: Schedule.spaced("1 second"),
                    }),
                );
                return yield* Effect.provide(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const watching = yield* Effect.forkScoped(
                            Stream.runCollect(Stream.take(db.tokens.changes, 2)),
                        );
                        yield* settle;
                        server.sockets[0]?.emit("close", { code: 1006 });
                        yield* settle;
                        yield* TestClock.adjust("1 second");
                        yield* settle;
                        answer(server, "signin", { access: renewed, refresh: "second" });
                        yield* settle;
                        return [...(yield* Fiber.join(watching))];
                    }),
                    client,
                );
            }).pipe(
                Effect.forkScoped,
                Effect.tap(() => settle),
                Effect.tap(() =>
                    Effect.sync(() =>
                        answer(server, "signin", { access: first, refresh: "first" }),
                    ),
                ),
                Effect.flatMap(Fiber.join),
            ),
        );
        expect(
            seen.map((tokens) =>
                tokens === undefined
                    ? undefined
                    : [
                          Redacted.value(tokens.access),
                          tokens.refresh === undefined ? undefined : Redacted.value(tokens.refresh),
                      ],
            ),
        ).toEqual([
            [first, "first"],
            [renewed, "second"],
        ]);
    });

    test("a session the server refused to attach at a restore is closed, and refuses its calls", async () => {
        const server = fakeServer({ version: "surrealdb-3.0.0" });
        const seen = await run(
            Effect.gen(function* () {
                const client = Layer.provideMerge(
                    Surreal.layer(),
                    WebSocketTransport.layer("ws://127.0.0.1:8000/rpc", {
                        dial: server.dial,
                        reconnect: Schedule.spaced("1 second"),
                    }),
                );
                return yield* Effect.provide(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const making = yield* Effect.forkScoped(db.newSession());
                        yield* settle;
                        answer(server, "attach", null);
                        yield* settle;
                        const other = yield* Fiber.join(making);
                        const before = yield* other.closed;
                        server.sockets[0]?.emit("close", { code: 1006 });
                        yield* settle;
                        yield* TestClock.adjust("1 second");
                        yield* settle;
                        for (const refused of server.pending("attach")) {
                            server.error(refused, { code: -32000, message: "Session limit" });
                        }
                        yield* settle;
                        const after = yield* other.closed;
                        const refused = yield* Effect.flip(other.query("RETURN 1"));
                        return { before, after, refused };
                    }),
                    client,
                );
            }),
        );
        expect(seen.before).toBe(false);
        expect(seen.after).toBe(true);
        expect(seen.refused).toMatchObject({ _tag: "SurrealUsageError", reason: "session-closed" });
    });

    test("a provider that gives a token: a restore authenticates with the token it gives next", async () => {
        const server = fakeServer({ version: "surrealdb-3.0.0" });
        const first = jwt(30);
        const renewed = jwt(3600);
        let asked = 0;
        const provider = Effect.sync(() => {
            asked += 1;
            return AccessToken(Redacted.make(asked === 1 ? first : renewed));
        });
        const seen = await run(
            Effect.gen(function* () {
                const client = Layer.provideMerge(
                    Surreal.layer({ auth: Auth.provider(provider) }),
                    WebSocketTransport.layer("ws://127.0.0.1:8000/rpc", {
                        dial: server.dial,
                        reconnect: Schedule.spaced("1 second"),
                    }),
                );
                return yield* Effect.provide(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const reports = yield* Effect.forkScoped(
                            Stream.runCollect(Stream.take(db.status.restored.changes, 2)),
                        );
                        yield* settle;
                        server.sockets[0]?.emit("close", { code: 1006 });
                        yield* settle;
                        yield* TestClock.adjust("1 second");
                        yield* settle;
                        const sent = server
                            .pending("authenticate")
                            .filter((each) => each.socket === server.sockets[1])
                            .map((each) => each.params);
                        answer(server, "authenticate", null);
                        yield* settle;
                        const all = yield* Fiber.join(reports);
                        const token = yield* db.accessToken;
                        return {
                            sent,
                            how: [...all].at(-1)?.[0]?.authentication,
                            token: token === undefined ? undefined : Redacted.value(token),
                        };
                    }),
                    client,
                );
            }).pipe(
                Effect.forkScoped,
                Effect.tap(() => settle),
                Effect.tap(() => Effect.sync(() => answer(server, "authenticate", null))),
                Effect.flatMap(Fiber.join),
            ),
        );
        expect(seen.sent).toEqual([[renewed]]);
        expect(seen.how).toBe("credentials");
        expect(seen.token).toBe(renewed);
    });

    test("status.failure holds the last failure to connect, 2.2.2's error event", async () => {
        // Every socket is refused until the test lets the server take one.
        let refusing = true;
        const server = fakeServer({
            version: "surrealdb-3.0.0",
            sockets: () => (refusing ? "refuse" : { open: "cbor" }),
        });
        const seen = await run(
            Effect.gen(function* () {
                const client = Layer.provideMerge(
                    Surreal.layer({ startup: "background" }),
                    WebSocketTransport.layer("ws://127.0.0.1:8000/rpc", {
                        dial: server.dial,
                        reconnect: Schedule.spaced("1 second"),
                    }),
                );
                return yield* Effect.provide(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        yield* settle;
                        const failed = yield* db.status.failure.current;
                        refusing = false;
                        yield* TestClock.adjust("1 second");
                        yield* settle;
                        return { failed, status: yield* db.status.current };
                    }),
                    client,
                );
            }),
        );
        expect(seen.failed).toMatchObject({ _tag: "SurrealConnectError" });
        expect(seen.status).toBe("connected");
    });
});

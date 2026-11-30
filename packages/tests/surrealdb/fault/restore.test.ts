/**
 * Fault test of F12 through the whole client: `Surreal.layer` over a WebSocket transport on a
 * scripted server, under a test clock. The application's credentials provider signs the client
 * in, then fails when a reconnect asks it again. What the restore did is on the client's
 * read-only `restored` view: the session is unauthenticated, with the provider's failure as the
 * cause, and its access token is gone.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { SurrealAuthResolverError } from "../../../sdk/src/errors.ts";
import { Auth } from "../../../sdk/src/Session.ts";
import { Surreal } from "../../../sdk/src/Surreal.ts";
import { connection, SurrealTransport } from "../../../sdk/src/transport/Transport.ts";
import { connect, WebSocketTransport } from "../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "../unit/transport/clock.ts";
import { answer, fakeServer } from "../unit/transport/fake-server.ts";

/** A JWT whose expiry is `exp` seconds after the test clock's start. */
const jwt = (exp: number): string => {
    const part = (value: unknown) =>
        btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    return `${part({ alg: "none" })}.${part({ exp })}.signature`;
};

describe("F12: what a restore did, on the client's read-only view", () => {
    test("a provider that fails at a reconnect: the report holds the cause, the session is unauthenticated", async () => {
        const server = fakeServer();
        const failure = new SurrealAuthResolverError({ cause: "the vault is down" });
        let asked = 0;
        const provider = Effect.suspend(() => {
            asked += 1;
            return asked === 1
                ? Effect.succeed({ username: "root", password: Redacted.make("secret") })
                : Effect.fail(failure);
        });
        const seen = await run(
            Effect.gen(function* () {
                const opened = yield* connect("ws://127.0.0.1:8000/rpc", {
                    dial: server.dial,
                    reconnect: Schedule.spaced("1 second"),
                });
                const client = Layer.provide(
                    Surreal.layer({ auth: Auth.provider(provider) }),
                    Layer.succeed(SurrealTransport, { ...opened, connection: connection() }),
                );
                return yield* Effect.provide(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const before = yield* db.status.restored.current;
                        // The view's values, up to the first report.
                        const next = yield* Effect.forkScoped(
                            Stream.runCollect(
                                Stream.takeUntil(
                                    db.status.restored.changes,
                                    (each) => each.length > 0,
                                ),
                            ),
                        );
                        yield* settle;
                        // The socket drops; the supervisor dials the next one.
                        server.sockets[0]?.emit("close", { code: 1006 });
                        yield* settle;
                        yield* TestClock.adjust("1 second");
                        yield* settle;
                        const reports = yield* Fiber.join(next);
                        return { before, reports, token: yield* db.accessToken };
                    }),
                    client,
                );
            }).pipe(
                Effect.forkScoped,
                Effect.tap(() => settle),
                // The start signs in with the provider's credentials; the token it gets is within
                // the margin, so the restore asks the provider again.
                Effect.tap(() =>
                    Effect.sync(() => answer(server, "signin", { access: jwt(30), refresh: null })),
                ),
                Effect.flatMap(Fiber.join),
            ),
        );
        expect(seen.before).toEqual([]);
        const reports = [...seen.reports].at(-1) ?? [];
        expect(reports).toEqual([
            { session: undefined, authentication: "unauthenticated", refusals: [failure] },
        ]);
        expect(reports[0]?.refusals[0]).toBe(failure);
        expect(seen.token).toBeUndefined();
    });
});

describe("N03: the token a restore renewed is the client's token", () => {
    test("a provider that signs in again at a reconnect: accessToken, fork and revoke use the renewed token", async () => {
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
                        const before = yield* db.accessToken;
                        const next = yield* Effect.forkScoped(
                            Stream.runCollect(
                                Stream.takeUntil(
                                    db.status.restored.changes,
                                    (each) => each.length > 0,
                                ),
                            ),
                        );
                        yield* settle;
                        server.sockets[0]?.emit("close", { code: 1006 });
                        yield* settle;
                        yield* TestClock.adjust("1 second");
                        yield* settle;
                        answer(server, "signin", { access: renewed, refresh: "second" });
                        yield* settle;
                        const reports = yield* Fiber.join(next);
                        const token = yield* db.accessToken;
                        // The fork signs its new session in with the session's token.
                        const forking = yield* Effect.forkScoped(db.fork);
                        yield* settle;
                        answer(server, "attach", null);
                        yield* settle;
                        const forkAuth = server.pending("authenticate").map((each) => each.params);
                        answer(server, "authenticate", null);
                        yield* settle;
                        yield* Fiber.join(forking);
                        const revoking = yield* Effect.forkScoped(db.revoke());
                        yield* settle;
                        const revoked = server.pending("revoke").map((each) => each.params);
                        answer(server, "revoke", null);
                        yield* settle;
                        yield* Fiber.join(revoking);
                        return { before, reports, token, forkAuth, revoked };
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
        expect(seen.before === undefined ? undefined : Redacted.value(seen.before)).toBe(first);
        const reports = [...seen.reports].at(-1) ?? [];
        expect(reports[0]?.authentication).toBe("credentials");
        expect(seen.token === undefined ? undefined : Redacted.value(seen.token)).toBe(renewed);
        expect(seen.forkAuth).toEqual([[renewed]]);
        expect(seen.revoked).toEqual([[{ access: renewed, refresh: "second" }]]);
    });
});

describe("invalidate on a provider session, as in 2.2.2", () => {
    test("a reconnect after invalidate asks the provider again and signs the session in", async () => {
        const server = fakeServer({ version: "surrealdb-3.0.0" });
        let asked = 0;
        const provider = Effect.sync(() => {
            asked += 1;
            return { username: "root", password: Redacted.make("secret") };
        });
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
                        const invalidating = yield* Effect.forkScoped(db.invalidate);
                        yield* settle;
                        const invalidated = server.pending("invalidate").length;
                        answer(server, "invalidate", null);
                        yield* settle;
                        yield* Fiber.join(invalidating);
                        const afterInvalidate = yield* db.accessToken;
                        const askedBefore = asked;
                        server.sockets[0]?.emit("close", { code: 1006 });
                        yield* settle;
                        yield* TestClock.adjust("1 second");
                        yield* settle;
                        const signins = server.pending("signin").length;
                        answer(server, "signin", { access: renewed, refresh: null });
                        yield* settle;
                        return {
                            invalidated,
                            afterInvalidate,
                            askedBefore,
                            askedAfter: asked,
                            signins,
                            token: yield* db.accessToken,
                        };
                    }),
                    client,
                );
            }).pipe(
                Effect.forkScoped,
                Effect.tap(() => settle),
                Effect.tap(() =>
                    Effect.sync(() =>
                        answer(server, "signin", { access: jwt(3600), refresh: null }),
                    ),
                ),
                Effect.flatMap(Fiber.join),
            ),
        );
        expect(seen.invalidated).toBe(1);
        expect(seen.afterInvalidate).toBeUndefined();
        expect(seen.askedBefore).toBe(1);
        // 2.2.2's invalidate does not mark the session as taken over (controller `:509`,
        // `#handleAuthInvalidate`), so its restore applies the provider again (`:1244`).
        expect(seen.askedAfter).toBe(2);
        expect(seen.signins).toBe(1);
        expect(seen.token === undefined ? undefined : Redacted.value(seen.token)).toBe(renewed);
    });
});

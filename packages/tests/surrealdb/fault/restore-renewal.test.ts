/**
 * 2.2.2's `expiryMargin` and `invalidateOnExpiry` at a restore (`controller/index.ts` of 2.2.2,
 * `:1200-1227`): after a reconnect a session's access token is given back only when it does not
 * expire within the margin, and with `invalidateOnExpiry` the session is left unauthenticated.
 * Through the whole client, `Surreal.layerWebSocket`, on a scripted server, under a test clock.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Auth } from "../../../sdk/src/Session.ts";
import { Surreal, type WebSocketConfig } from "../../../sdk/src/Surreal.ts";
import type { RestoredAuthentication } from "../../../sdk/src/transport/Transport.ts";
import { run, settle } from "../unit/transport/clock.ts";
import { answer, fakeServer } from "../unit/transport/fake-server.ts";

/** A JWT whose expiry is `exp` seconds after the test clock's start. */
const jwt = (exp: number): string => {
    const part = (value: unknown) =>
        btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    return `${part({ alg: "none" })}.${part({ exp })}.signature`;
};

const root = { username: "root", password: Redacted.make("secret") };

/**
 * Signs the caller in with a token of an hour and a refresh token, drops the socket, and
 * answers each restore call. What the restore sent to authenticate, and how it reports it.
 */
const restoreWith = (config: Omit<WebSocketConfig, "transport">, byGetters = false) => {
    const server = fakeServer({ version: "surrealdb-3.0.0" });
    // The same configuration, given through getters of a class: each field is read by its name.
    class Config {
        get expiryMargin() {
            return config.expiryMargin;
        }
        get invalidateOnExpiry() {
            return config.invalidateOnExpiry;
        }
        get reconnect() {
            return Schedule.spaced("1 second");
        }
        get transport() {
            return { dial: server.dial };
        }
    }
    const given: WebSocketConfig = byGetters
        ? new Config()
        : { ...config, reconnect: Schedule.spaced("1 second"), transport: { dial: server.dial } };
    return run(
        Effect.provide(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const signing = yield* Effect.forkScoped(db.signin(root));
                yield* settle;
                answer(server, "signin", { access: jwt(3600), refresh: "first" });
                yield* settle;
                yield* Fiber.join(signing);
                const next = yield* Effect.forkScoped(
                    Stream.runCollect(
                        Stream.takeUntil(db.status.restored.changes, (each) => each.length > 0),
                    ),
                );
                yield* settle;
                server.sockets[0]?.emit("close", { code: 1006 });
                yield* settle;
                yield* TestClock.adjust("1 second");
                yield* settle;
                const sent = ["authenticate", "refresh", "signin"].filter(
                    (method) => server.pending(method).length > 0,
                );
                answer(server, "authenticate", null);
                answer(server, "refresh", { access: jwt(7200), refresh: "second" });
                yield* settle;
                const reports = [...(yield* Fiber.join(next))].at(-1) ?? [];
                const authentication: RestoredAuthentication | undefined =
                    reports[0]?.authentication;
                return { sent, authentication, token: yield* db.accessToken };
            }),
            Surreal.layerWebSocket("ws://127.0.0.1:8000/rpc", given),
        ),
    );
};

describe("a restore by expiryMargin and invalidateOnExpiry", () => {
    test("by default a token of an hour is given back", async () => {
        const seen = await restoreWith({});
        expect(seen.sent).toEqual(["authenticate"]);
        expect(seen.authentication).toBe("token");
    });

    test("a token that expires within expiryMargin is not given back: the refresh token renews it", async () => {
        const seen = await restoreWith({ expiryMargin: "2 hours" });
        expect(seen.sent).toEqual(["refresh"]);
        expect(seen.authentication).toBe("refresh");
        expect(seen.token === undefined ? undefined : Redacted.value(seen.token)).toBe(jwt(7200));
    });

    test("expiryMargin and invalidateOnExpiry given through getters reach the transport's restore", async () => {
        const margin = await restoreWith({ expiryMargin: "2 hours" }, true);
        expect(margin.sent).toEqual(["refresh"]);
        const invalidated = await restoreWith({ invalidateOnExpiry: true }, true);
        expect(invalidated.sent).toEqual([]);
        expect(invalidated.authentication).toBe("unauthenticated");
    });

    test("invalidateOnExpiry leaves the session unauthenticated, as 2.2.2 invalidated it", async () => {
        const seen = await restoreWith({ invalidateOnExpiry: true });
        expect(seen.sent).toEqual([]);
        expect(seen.authentication).toBe("unauthenticated");
        expect(seen.token).toBeUndefined();
    });
});

describe("a restore's new token and the renewal before expiry", () => {
    test("the renewal waits for the token the restore installed, not the one before it", async () => {
        const server = fakeServer({ version: "surrealdb-3.0.0" });
        let asked = 0;
        const provider = Effect.sync(() => {
            asked += 1;
            return root;
        });
        const seen = await run(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* settle;
                    // The token of the start expires within the margin, so the restore at one
                    // second asks the provider again, and gets a token of an hour.
                    server.sockets[0]?.emit("close", { code: 1006 });
                    yield* settle;
                    yield* TestClock.adjust("1 second");
                    yield* settle;
                    answer(server, "signin", { access: jwt(3600), refresh: null });
                    yield* settle;
                    const afterRestore = asked;
                    // The first token's renewal was due at 30 seconds.
                    yield* TestClock.adjust("60 seconds");
                    yield* settle;
                    const token = yield* db.accessToken;
                    return {
                        afterRestore,
                        afterAMinute: asked,
                        pending: server.pending("signin").length,
                        token: token === undefined ? undefined : Redacted.value(token),
                    };
                }),
                Surreal.layerWebSocket("ws://127.0.0.1:8000/rpc", {
                    auth: Auth.provider(provider),
                    reconnect: Schedule.spaced("1 second"),
                    transport: { dial: server.dial },
                }),
            ).pipe(
                Effect.forkScoped,
                Effect.tap(() => settle),
                Effect.tap(() =>
                    Effect.sync(() => answer(server, "signin", { access: jwt(30), refresh: null })),
                ),
                Effect.flatMap(Fiber.join),
            ),
        );
        expect(seen.afterRestore).toBe(2);
        expect(seen.afterAMinute).toBe(2);
        expect(seen.pending).toBe(0);
        expect(seen.token).toBe(jwt(3600));
    });
});

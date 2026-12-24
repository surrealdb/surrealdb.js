/**
 * What `Auth.provider` is asked, through the whole client: `Surreal.layer` over a WebSocket
 * transport on a scripted server, under a test clock. The rows of `AuthCallable` and
 * `AuthResolverOnConnect` in `v3/PARITY.md` lean on it: at a reconnect, a session whose access
 * token is still valid is given that token back, and the provider is not asked (decision 24).
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { AccessName, Database, Namespace } from "../../../../sdk/src/Brand.ts";
import { signinParams } from "../../../../sdk/src/internal/sessions.ts";
import { Auth } from "../../../../sdk/src/Session.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { WebSocketTransport } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "../transport/clock.ts";
import { answer, fakeServer } from "../transport/fake-server.ts";

/** A JWT whose expiry is `exp` seconds after the test clock's start. */
const jwt = (exp: number): string => {
    const part = (value: unknown) =>
        btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    return `${part({ alg: "none" })}.${part({ exp })}.signature`;
};

describe("Auth.provider at a reconnect", () => {
    test("a session whose token is still valid is restored with it, and the provider is not asked again", async () => {
        const server = fakeServer({ version: "surrealdb-3.0.0" });
        let asked = 0;
        const provider = Effect.sync(() => {
            asked += 1;
            return { username: "root", password: Redacted.make("secret") };
        });
        const token = jwt(3600);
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
                        const before = asked;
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
                        const authenticate = server
                            .pending("authenticate")
                            .map((each) => each.params);
                        answer(server, "authenticate", null);
                        yield* settle;
                        const reports = yield* Fiber.join(next);
                        return { before, after: asked, authenticate, reports };
                    }),
                    client,
                );
            }).pipe(
                Effect.forkScoped,
                Effect.tap(() => settle),
                Effect.tap(() =>
                    Effect.sync(() => answer(server, "signin", { access: token, refresh: "r" })),
                ),
                Effect.flatMap(Fiber.join),
            ),
        );
        expect(seen.before).toBe(1);
        expect(seen.authenticate).toEqual([[token]]);
        expect(([...seen.reports].at(-1) ?? [])[0]?.authentication).toBe("token");
        expect(seen.after).toBe(1);
        expect(server.pending("signin")).toHaveLength(0);
    });
});

describe("the sign-in each form of Credentials sends", () => {
    const password = Redacted.make("secret");
    const ns = Namespace("ns");
    const db = Database("db");

    test("a system user sends user and pass, with ns and db when given, as 2.2.2 did", () => {
        expect(signinParams({ username: "root", password })).toEqual({
            user: "root",
            pass: "secret",
        });
        expect(signinParams({ username: "u", password, namespace: ns })).toEqual({
            user: "u",
            pass: "secret",
            ns: "ns",
        });
        expect(signinParams({ username: "u", password, namespace: ns, database: db })).toEqual({
            user: "u",
            pass: "secret",
            ns: "ns",
            db: "db",
        });
    });

    test("a record user sends its variables beside ac, ns and db, which no variable overrides", () => {
        expect(
            signinParams({
                access: AccessName("account"),
                namespace: ns,
                database: db,
                variables: { email: "a@example.com", ac: "other", ns: "other" },
            }),
        ).toEqual({ email: "a@example.com", ac: "account", ns: "ns", db: "db" });
    });
});

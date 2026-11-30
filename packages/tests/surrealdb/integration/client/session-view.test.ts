/**
 * The session's state is what its transport holds (N03), against a real server: a session that
 * `newSession` signed in with its provider shows the token the server gave, and `use` shows what
 * the server answered it selected, not what the caller asked.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import {
    AccessName,
    Auth,
    type Capability,
    Database,
    Namespace,
    Surreal,
} from "../../../../sdk/src/index.ts";
import { startHookLimit } from "../limits.ts";
import { type ServerGate, sessions, testOn } from "../server-version.ts";
import { type Server, start } from "./server.ts";

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

const root = { username: "root", password: Redacted.make("root") } as const;

const value = <A, E>(exit: Exit.Exit<A, E>): A => {
    if (Exit.isSuccess(exit)) return exit.value;
    throw new Error(`expected success, got ${Cause.pretty(exit.cause)}`);
};

const over = <A, E>(program: Effect.Effect<A, E, Surreal | Capability.All>) =>
    Effect.runPromiseExit(
        Effect.scoped(
            Effect.provide(
                program,
                Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {
                    auth: Auth.provider(Effect.succeed(root)),
                }),
            ),
        ),
    );

describe("the session view (N03), over WebSocket", () => {
    testOn(sessions)(
        "a session newSession signed in with its provider shows the server's token",
        async () => {
            const exit = await over(
                Effect.scoped(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const kept = yield* db.newSession({
                            auth: Auth.provider(Effect.succeed(root)),
                        });
                        const token = yield* kept.accessToken;
                        // The token is the server's: another session is signed in with it.
                        const other = yield* db.newSession();
                        if (token !== undefined) yield* other.authenticate(token);
                        // Allowed to root only: an anonymous session is refused.
                        const allowed = Exit.isSuccess(
                            yield* Effect.exit(other.query("INFO FOR ROOT")),
                        );
                        return { token, allowed };
                    }),
                ),
            );
            const got = value(exit);
            expect(got.token).toBeDefined();
            expect(got.allowed).toBe(true);
        },
    );

    // A server of 3.x selects its defaults and says so; one of 2.x selects nothing: either way the
    // session shows what the server holds.
    test("use({}) shows what the server holds selected", async () => {
        const exit = await over(
            Effect.gen(function* () {
                const db = yield* Surreal;
                yield* db.use({});
                const [selected] = yield* db.query("RETURN [session::ns(), session::db()]");
                return { shown: [yield* db.namespace, yield* db.database], selected };
            }),
        );
        const got = value(exit);
        expect(got.shown).toEqual(
            Array.isArray(got.selected)
                ? got.selected.map((name) =>
                      typeof name === "string" ? Namespace(name) : undefined,
                  )
                : [],
        );
    });
});

/** A record access `WITH REFRESH`, and so `refresh`, came with SurrealDB 3.0. */
const refreshAccess: ServerGate = {
    from: "3.0.0",
    reason: "a record access WITH REFRESH, and the refresh method, are not in SurrealDB 2.x",
};

describe("tokens, using and refresh against the server, over WebSocket", () => {
    testOn(refreshAccess)(
        "using and tokens are watched as the server answers; a refresh renews once, and its spent token is refused",
        async () => {
            const namespace = Namespace("view");
            const database = Database("refresh");
            const exit = await over(
                Effect.scoped(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const selections = yield* Effect.forkScoped(
                            Stream.runCollect(Stream.take(db.using.changes, 2)),
                        );
                        const tokens = yield* Effect.forkScoped(
                            Stream.runCollect(Stream.take(db.tokens.changes, 3)),
                        );
                        yield* db.query(
                            "DEFINE NAMESPACE IF NOT EXISTS view; USE NS view; DEFINE DATABASE IF NOT EXISTS refresh",
                        );
                        yield* db.use({ namespace, database });
                        yield* db.query(
                            "DEFINE TABLE IF NOT EXISTS user SCHEMALESS PERMISSIONS FOR select WHERE id = $auth.id; DEFINE ACCESS OVERWRITE acct ON DATABASE TYPE RECORD SIGNUP (CREATE user SET name = $name) SIGNIN (SELECT * FROM user WHERE name = $name) WITH REFRESH DURATION FOR TOKEN 1h",
                        );
                        const access = AccessName("acct");
                        const first = yield* db.signup({
                            access,
                            namespace,
                            database,
                            variables: { name: "ada" },
                        });
                        const refresh = first.refresh;
                        if (refresh === undefined) return yield* Effect.die("no refresh token");
                        const renewed = yield* db.refresh({ access: first.access, refresh });
                        const [who] = yield* db.query("RETURN $auth.name");
                        const spent = yield* Effect.flip(
                            db.refresh({ access: first.access, refresh }),
                        );
                        return {
                            renewedDiffers:
                                Redacted.value(renewed.access) !== Redacted.value(first.access),
                            who,
                            spent: spent._tag,
                            selections: [...(yield* Fiber.join(selections))],
                            watched: [...(yield* Fiber.join(tokens))].map((each) =>
                                each === undefined ? undefined : Redacted.value(each.access),
                            ),
                            first: Redacted.value(first.access),
                            renewed: Redacted.value(renewed.access),
                        };
                    }),
                ),
            );
            const got = value(exit);
            expect(got.renewedDiffers).toBe(true);
            expect(got.who).toBe("ada");
            expect(got.spent).toBe("SurrealAuthenticationError");
            expect(got.selections.at(-1)).toEqual({ namespace, database });
            // The root sign-in of the start, then the sign-up's token, then the refresh's.
            expect(got.watched.slice(1)).toEqual([got.first, got.renewed]);
        },
    );
});

describe("the last failure to connect, against a port with no server", () => {
    test("status.failure is the dial's SurrealConnectError, 2.2.2's error event", async () => {
        const exit = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.provide(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const seen = yield* Stream.runCollect(
                            Stream.takeUntil(
                                db.status.failure.changes,
                                (each) => each !== undefined,
                            ),
                        );
                        return [...seen].at(-1);
                    }),
                    // Port 1 is never a server's: every dial is refused.
                    Surreal.layerWebSocket("ws://127.0.0.1:1/rpc", { startup: "background" }),
                ),
            ),
        );
        expect(value(exit)).toMatchObject({ _tag: "SurrealConnectError" });
    });
});

describe("the session view (N03), over HTTP", () => {
    test("use, set and a provider's sign-in are what the session shows", async () => {
        const exit = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.provide(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        yield* db.query(
                            "DEFINE NAMESPACE IF NOT EXISTS view; USE NS view; DEFINE DATABASE IF NOT EXISTS http",
                        );
                        yield* db.use({ namespace: Namespace("view"), database: Database("http") });
                        yield* db.set("who", "ada");
                        const [who] = yield* db.query("RETURN $who");
                        return {
                            using: yield* db.using.current,
                            variables: yield* db.variables,
                            token: (yield* db.accessToken) !== undefined,
                            who,
                        };
                    }),
                    Surreal.layerHttp(`http://127.0.0.1:${server.port}/rpc`, {
                        auth: Auth.provider(Effect.succeed(root)),
                    }),
                ),
            ),
        );
        expect(value(exit)).toEqual({
            using: { namespace: Namespace("view"), database: Database("http") },
            variables: { who: "ada" },
            token: true,
            who: "ada",
        });
    });
});

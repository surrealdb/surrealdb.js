/**
 * 2.2.2's renewal before expiry, against a real server: a session signed in by its provider as
 * a user whose tokens last five seconds is signed in again `expiryMargin` before its token
 * expires, and is still allowed what the user is allowed after the first token has expired.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { Auth, Database, Namespace, Surreal } from "../../../../sdk/src/index.ts";
import { startHookLimit } from "../limits.ts";
import { sessions, testOn } from "../server-version.ts";
import { type Server, start } from "./server.ts";

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

const root = { username: "root", password: Redacted.make("root") } as const;
const brief = { username: "brief", password: Redacted.make("brief") } as const;

const value = <A, E>(exit: Exit.Exit<A, E>): A => {
    if (Exit.isSuccess(exit)) return exit.value;
    throw new Error(`expected success, got ${Cause.pretty(exit.cause)}`);
};

const config = { auth: Auth.provider(Effect.succeed(brief)), expiryMargin: "1 second" } as const;

/** The client over WebSocket or HTTP, signed in by its provider as the brief user. */
const over = <A, E>(scheme: "ws" | "http", program: Effect.Effect<A, E, Surreal | Scope.Scope>) =>
    Effect.runPromiseExit(
        Effect.scoped(
            scheme === "ws"
                ? Effect.provide(
                      program,
                      Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, config),
                  )
                : Effect.provide(
                      program,
                      Surreal.layerHttp(`http://127.0.0.1:${server.port}/rpc`, config),
                  ),
        ),
    );

const defineBrief = () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.provide(
                Effect.flatMap(Surreal, (db) =>
                    db.query(
                        "DEFINE USER OVERWRITE brief ON ROOT PASSWORD 'brief' ROLES OWNER DURATION FOR TOKEN 5s",
                    ),
                ),
                Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {
                    auth: Auth.provider(Effect.succeed(root)),
                }),
            ),
        ),
    );

describe("renewal before expiry against the server", () => {
    for (const scheme of ["ws", "http"] as const) {
        test(`over ${scheme}: a provider session is signed in again before its token of five seconds expires`, async () => {
            await defineBrief();
            const exit = await over(
                scheme,
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const tokens = yield* Effect.forkScoped(
                        Stream.runCollect(Stream.take(db.tokens.changes, 2)),
                    );
                    const seen = [...(yield* Fiber.join(tokens))];
                    // Past the first token's expiry: the session is still the user.
                    yield* Effect.sleep("2 seconds");
                    const [info] = yield* db.query("INFO FOR ROOT");
                    return { seen, info };
                }),
            );
            const got = value(exit);
            const [first, second] = got.seen.map((each) =>
                each === undefined ? undefined : Redacted.value(each.access),
            );
            expect(first).toBeDefined();
            expect(second).toBeDefined();
            expect(second).not.toBe(first);
            expect(got.info).toBeDefined();
        }, 20_000);
    }
});

describe("renewal before expiry of a fork against the server, over WebSocket", () => {
    testOn(sessions)(
        "a fork of a provider session is signed in again by the provider before its token expires",
        async () => {
            await defineBrief();
            const exit = await Effect.runPromiseExit(
                Effect.scoped(
                    Effect.provide(
                        Effect.gen(function* () {
                            const db = yield* Surreal;
                            const forked = yield* db.fork;
                            const tokens = yield* Effect.forkScoped(
                                Stream.runCollect(Stream.take(forked.tokens.changes, 2)),
                            );
                            const seen = [...(yield* Fiber.join(tokens))];
                            yield* Effect.sleep("2 seconds");
                            const [info] = yield* forked.query("INFO FOR ROOT");
                            return { seen, info };
                        }),
                        Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, config),
                    ),
                ),
            );
            const got = value(exit);
            const [first, second] = got.seen.map((each) =>
                each === undefined ? undefined : Redacted.value(each.access),
            );
            expect(first).toBeDefined();
            expect(second).toBeDefined();
            expect(second).not.toBe(first);
            expect(got.info).toBeDefined();
        },
        20_000,
    );
});

describe("renewal before expiry against the caller's own sign-in", () => {
    const first = { username: "first", password: Redacted.make("first") } as const;
    const second = { username: "second", password: Redacted.make("second") } as const;
    const defineBoth = () =>
        Effect.runPromise(
            Effect.scoped(
                Effect.provide(
                    Effect.flatMap(Surreal, (db) =>
                        db.query(
                            "DEFINE NAMESPACE IF NOT EXISTS renewal; USE NS renewal; DEFINE DATABASE IF NOT EXISTS renewal; DEFINE USER OVERWRITE first ON ROOT PASSWORD 'first' ROLES OWNER DURATION FOR TOKEN 6s; DEFINE USER OVERWRITE second ON ROOT PASSWORD 'second' ROLES OWNER DURATION FOR TOKEN 1h",
                        ),
                    ),
                    Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {
                        auth: Auth.provider(Effect.succeed(root)),
                    }),
                ),
            ),
        );
    for (const scheme of ["ws", "http"] as const) {
        test(`over ${scheme}: a sign-in made while the provider answers stays the session's`, async () => {
            await defineBoth();
            let asked = 0;
            // The provider's second answer, the renewal's, takes two seconds.
            const provider = Effect.gen(function* () {
                asked += 1;
                if (asked > 1) yield* Effect.sleep("2 seconds");
                return first;
            });
            const options = {
                namespace: Namespace("renewal"),
                database: Database("renewal"),
                auth: Auth.provider(provider),
                expiryMargin: "2 seconds",
            } as const;
            const program = Effect.gen(function* () {
                const db = yield* Surreal;
                const [before] = yield* db.query("RETURN $token.ID");
                // The renewal asks the provider at four seconds; the caller signs in meanwhile.
                yield* Effect.sleep("4500 millis");
                yield* db.signin(second);
                yield* Effect.sleep("3 seconds");
                const [after] = yield* db.query("RETURN $token.ID");
                return { before, after };
            });
            const exit = await Effect.runPromiseExit(
                Effect.scoped(
                    scheme === "ws"
                        ? Effect.provide(
                              program,
                              Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, options),
                          )
                        : Effect.provide(
                              program,
                              Surreal.layerHttp(`http://127.0.0.1:${server.port}/rpc`, options),
                          ),
                ),
            );
            const got = value(exit);
            expect(asked).toBe(2);
            expect(got.before).toBe("first");
            expect(got.after).toBe("second");
        }, 20_000);
    }
});

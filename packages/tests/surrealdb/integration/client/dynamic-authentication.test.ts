/**
 * Ported from 2.x `integration/dynamic-authentication.test.ts`: the cases that have a 3.0 form.
 * 2.2.2's `authentication` callback is `Auth.provider(effect)`, asked when the session is made,
 * at a restore and before its token expires. Its cases of credentials resolved for each request
 * and of a call made as someone else have none; the file's row of `v3/PARITY.md` says why.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
    AccessName,
    Auth,
    Database,
    Namespace,
    type ProvidedAuth,
    RecordId,
    Surreal,
    SurrealAuthResolverError,
} from "../../../../sdk/src/index.ts";
import { startHookLimit } from "../limits.ts";
import { serverBefore } from "../server-version.ts";
import { type Server, start } from "./server.ts";

let server: Server;
const namespace = Namespace("dynamic");
const database = Database("authentication");

beforeAll(async () => {
    server = await start();
    const record = serverBefore("3.0.0") ? "type::thing" : "type::record";
    await Effect.runPromise(
        Effect.scoped(
            Effect.provide(
                Effect.flatMap(Surreal, (db) =>
                    db.query(`
                        DEFINE NAMESPACE IF NOT EXISTS dynamic;
                        USE NS dynamic;
                        DEFINE DATABASE IF NOT EXISTS authentication;
                        USE DB authentication;
                        DEFINE TABLE OVERWRITE user PERMISSIONS FOR select WHERE id = $auth;
                        DEFINE ACCESS OVERWRITE user ON DATABASE TYPE RECORD
                            SIGNUP ( CREATE ${record}('user', $id) )
                            SIGNIN ( SELECT * FROM ${record}('user', $id) )
                            DURATION FOR TOKEN 61s;
                        DEFINE ACCESS OVERWRITE medium_user ON DATABASE TYPE RECORD
                            SIGNUP ( CREATE ${record}('user', $id) )
                            SIGNIN ( SELECT * FROM ${record}('user', $id) )
                            DURATION FOR TOKEN 5s;
                        UPSERT user:alice;
                    `),
                ),
                Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {
                    auth: Auth.provider(
                        Effect.succeed({ username: "root", password: Redacted.make("root") }),
                    ),
                }),
            ),
        ),
    );
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

const alice = (access: string): ProvidedAuth => ({
    access: AccessName(access),
    namespace,
    database,
    variables: { id: "alice" },
});

/** The client over WebSocket or HTTP, signed in by `provider`, in the test's database. */
const over = <A, E>(
    scheme: "ws" | "http",
    provider: Effect.Effect<ProvidedAuth, SurrealAuthResolverError>,
    program: Effect.Effect<A, E, Surreal | Scope.Scope>,
    expiryMargin?: "2 seconds",
) => {
    const config = {
        namespace,
        database,
        auth: Auth.provider(provider),
        ...(expiryMargin === undefined ? {} : { expiryMargin }),
    };
    return Effect.runPromiseExit(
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
};

const value = <A, E>(exit: Exit.Exit<A, E>): A => {
    if (Exit.isSuccess(exit)) return exit.value;
    throw new Error(`expected success, got ${Cause.pretty(exit.cause)}`);
};

const failureOf = <A, E>(exit: Exit.Exit<A, E>): E | undefined => {
    const found = Exit.findErrorOption(exit);
    return Option.isSome(found) ? found.value : undefined;
};

/** Who the session is, as the server says. */
const who = Effect.flatMap(Surreal, (db) => Effect.map(db.query("RETURN $auth.id"), ([id]) => id));

for (const scheme of ["ws", "http"] as const) {
    describe(`record access from a callback, over ${scheme}`, () => {
        test("is used when connecting", async () => {
            let asked = 0;
            const provider = Effect.sync(() => {
                asked += 1;
                return alice("user");
            });
            const got = value(
                await over(
                    scheme,
                    provider,
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        return { token: yield* db.accessToken, id: yield* who };
                    }),
                ),
            );
            expect(asked).toBe(1);
            expect(got.token).toBeDefined();
            expect(got.id).toEqual(new RecordId("user", "alice"));
        });

        test("is a static value too", async () => {
            const got = value(await over(scheme, Effect.succeed(alice("user")), who));
            expect(got).toEqual(new RecordId("user", "alice"));
        });

        test("fails the connection with a typed error when the callback throws", async () => {
            const failure = new SurrealAuthResolverError({ cause: "identity provider is down" });
            const error = failureOf(await over(scheme, Effect.fail(failure), Effect.void));
            expect(error).toBe(failure);
        });

        test("is refused by the server when the details are wrong, as a server error", async () => {
            const error = failureOf(
                await over(scheme, Effect.succeed(alice("no_such_access")), Effect.void),
            );
            // The server was reached and refused the start's sign-in: the layer did not connect,
            // and the server's failure is the cause.
            expect(error?._tag).toBe("SurrealConnectError");
            const cause = error?._tag === "SurrealConnectError" ? error.cause : undefined;
            expect(typeof cause === "object" && cause !== null && "_tag" in cause).toBe(true);
        });
    });

    describe(`a failing renewal, over ${scheme}`, () => {
        test("is tried again, and the session invalidated once its token expires", async () => {
            let asked = 0;
            const provider = Effect.suspend(() => {
                asked += 1;
                return asked > 1
                    ? Effect.fail(new SurrealAuthResolverError({ cause: "provider is down" }))
                    : Effect.succeed(alice("medium_user"));
            });
            const got = value(
                await over(
                    scheme,
                    provider,
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const tokens = yield* Effect.forkScoped(
                            Stream.runCollect(
                                Stream.takeUntil(db.tokens.changes, (each) => each === undefined),
                            ),
                        );
                        const seen = [...(yield* Fiber.join(tokens))];
                        return { seen, reported: yield* db.status.renewal.current };
                    }),
                    "2 seconds",
                ),
            );
            // Due two seconds before the token expires, then a second after, then two after that.
            expect(asked).toBeGreaterThanOrEqual(3);
            expect(got.seen.at(0)).toBeDefined();
            expect(got.seen.at(-1)).toBeUndefined();
            // Reported, 2.2.2's error event: the provider's failure.
            expect(got.reported?.cause._tag).toBe("SurrealAuthResolverError");
        }, 20_000);

        test("is tried again, and recovers when the provider does", async () => {
            let asked = 0;
            const provider = Effect.suspend(() => {
                asked += 1;
                return asked === 2
                    ? Effect.fail(new SurrealAuthResolverError({ cause: "provider is down" }))
                    : Effect.succeed(alice("medium_user"));
            });
            const got = value(
                await over(
                    scheme,
                    provider,
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const tokens = yield* Effect.forkScoped(
                            Stream.runCollect(Stream.take(db.tokens.changes, 2)),
                        );
                        const seen = [...(yield* Fiber.join(tokens))];
                        return { seen, id: yield* who };
                    }),
                    "2 seconds",
                ),
            );
            expect(asked).toBe(3);
            const [first, second] = got.seen.map((each) =>
                each === undefined ? undefined : Redacted.value(each.access),
            );
            expect(first).toBeDefined();
            expect(second).toBeDefined();
            expect(second).not.toBe(first);
            expect(got.id).toEqual(new RecordId("user", "alice"));
        }, 20_000);
    });
}

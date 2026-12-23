/**
 * Ported from 2.x `integration/connection.test.ts`. A client is a layer: building it connects,
 * and closing its scope closes it, once. The connection's state is shown as values to read and
 * not as fields to write (decision 35), so what 2.x read from `surreal.namespace` is read from
 * the server here, with `session::ns()` and `session::db()`. What 3.0 does not have is recorded
 * on the file's row of `v3/PARITY.md`.
 */
import { expect } from "bun:test";
import { Database, Namespace, Surreal } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { clientOf, run, suite, Target } from "../harness.ts";

/** The namespace and database the session has selected, as the server says. */
const selected = Effect.gen(function* () {
    const db = yield* Surreal;
    return yield* db.query("RETURN [session::ns(), session::db()]");
});

/** Runs `body` against a client of its own on the test's target, with `settings`. */
const withClient = <A, E>(
    settings: Parameters<typeof clientOf>[1],
    body: Effect.Effect<A, E, Surreal>,
) =>
    Effect.gen(function* () {
        const target = yield* Target;
        return yield* Effect.provide(body, clientOf(target, settings));
    });

run(
    suite({
        name: "connection",
        tests: [
            {
                name: "check version",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    expect((yield* db.version).startsWith("surrealdb-")).toBe(true);
                }),
            },
            {
                name: "health",
                run: withClient(
                    {},
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        expect(yield* db.health).toBeUndefined();
                    }),
                ),
            },
            {
                name: "allowed rpcs without namespace or database",
                run: withClient(
                    {},
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        yield* db.version;
                        yield* db.invalidate;
                    }),
                ),
            },
            {
                name: "access selected namespace and database",
                run: withClient(
                    {},
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        yield* db.use({
                            namespace: Namespace("test-ns"),
                            database: Database("test-db"),
                        });
                        expect(yield* selected).toStrictEqual([["test-ns", "test-db"]]);
                    }),
                ),
            },
            {
                name: "use separately, and the first choice is kept",
                run: withClient(
                    {},
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        yield* db.use({ namespace: Namespace("foo") });
                        yield* db.use({ database: Database("bar") });
                        expect(yield* selected).toStrictEqual([["foo", "bar"]]);
                        yield* db.query("DEFINE TABLE IF NOT EXISTS person SCHEMALESS");
                        expect(yield* db.query("SELECT * FROM person")).toStrictEqual([[]]);
                    }),
                ),
            },
            {
                name: "can select default namespace and database",
                server: {
                    from: "3.0.0",
                    reason: "a 2.x server selects no default namespace and database",
                },
                run: withClient(
                    {},
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        yield* db.use({});
                        expect([yield* db.namespace, yield* db.database]).toStrictEqual([
                            Namespace("main"),
                            Database("main"),
                        ]);
                    }),
                ),
            },
            {
                name: "connected event version: connected, and the version the server gives",
                run: withClient(
                    {},
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        expect(yield* db.status.current).toBe("connected");
                        expect(yield* db.version).toStartWith("surrealdb-");
                    }),
                ),
            },
            {
                name: "access token: the client's sign-in gives one, on a server",
                run: Effect.gen(function* () {
                    const target = yield* Target;
                    const token = yield* Effect.provide(
                        Effect.flatMap(Surreal, (db) => db.accessToken),
                        clientOf(target, {}),
                    );
                    // An engine is not signed in: there is no server to refuse an anonymous call.
                    expect(token !== undefined).toBe(target.server !== undefined);
                }),
            },
            {
                name: "using event: the selection, then each change of it",
                run: withClient(
                    { namespace: Namespace("foo"), database: Database("bar") },
                    Effect.scoped(
                        Effect.gen(function* () {
                            const db = yield* Surreal;
                            const watching = yield* Effect.forkScoped(
                                Stream.runCollect(Stream.take(db.using.changes, 2)),
                            );
                            yield* Effect.yieldNow;
                            yield* db.use({
                                namespace: Namespace("hello"),
                                database: Database("there"),
                            });
                            expect([...(yield* Fiber.join(watching))]).toStrictEqual([
                                { namespace: Namespace("foo"), database: Database("bar") },
                                { namespace: Namespace("hello"), database: Database("there") },
                            ]);
                        }),
                    ),
                ),
            },
            {
                name: "feature support",
                run: withClient(
                    {},
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        for (const feature of [
                            "sessions",
                            "refresh-tokens",
                            "transactions",
                        ] as const) {
                            expect(typeof db.supports(feature)).toBe("boolean");
                        }
                    }),
                ),
            },
            {
                name: "connection status: connected while the scope is open, closed after",
                run: Effect.gen(function* () {
                    const target = yield* Target;
                    const scope = yield* Scope.make();
                    const context = yield* Layer.buildWithScope(clientOf(target, {}), scope);
                    const db = yield* Effect.provide(
                        Effect.gen(function* () {
                            return yield* Surreal;
                        }),
                        context,
                    );
                    expect(yield* db.status.current).toBe("connected");
                    yield* Scope.close(scope, Exit.void);
                    // Closing it again does nothing: a scope closes once.
                    yield* Scope.close(scope, Exit.void);
                    expect(yield* db.status.current).toBe("closed");
                }),
            },
            {
                name: "a call made after closing fails at once",
                run: Effect.gen(function* () {
                    const target = yield* Target;
                    const scope = yield* Scope.make();
                    const context = yield* Layer.buildWithScope(clientOf(target, {}), scope);
                    const db = yield* Effect.provide(
                        Effect.gen(function* () {
                            return yield* Surreal;
                        }),
                        context,
                    );
                    yield* Scope.close(scope, Exit.void);
                    const after = yield* Effect.exit(db.version);
                    expect(Exit.isFailure(after)).toBe(true);
                }),
            },
        ],
    }),
);

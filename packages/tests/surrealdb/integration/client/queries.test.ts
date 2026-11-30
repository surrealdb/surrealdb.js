/**
 * The 2.x integration tests of queries, their errors, the SurrealQL timeout and sessions, ported
 * to 3.0 (`packages/tests/surrealdb/integration/query/{query,query-batch,timeout}.test.ts`,
 * `integration/structured-errors.test.ts` and `integration/sessions.test.ts`), against a real
 * server.
 *
 * What is not here, and why:
 * - 2.x's awaitable and pre-compiled queries, `inner`, `json` and `retry`: there are no builders
 *   (decision 9); a query is a string or a `BoundQuery`, and a repeat is `Effect.retry`.
 * - A batch combining builders and API requests: there are no builders, and the API is not built.
 *   A batch of texts and bound queries is one `BoundQuery`, joined with `append`.
 * - A batch inside a transaction: `transaction([...])`, the transaction lane's.
 * - The session list (`sessions()`), `await using` and a session's live queries: a session is a
 *   scope, its id sealed, and live queries are the transaction lane's.
 * - Restoring a session after a reconnect: the transport's (`unit/transport`).
 *
 * Needs the `surreal` binary. Run from `packages/tests/surrealdb`:
 * `bun test ./integration/client/queries.test.ts`, or `bun run v3:integration` from the root.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
    Auth,
    BoundQuery,
    type CallFailure,
    type Capability,
    Database,
    DateTime,
    Duration,
    Namespace,
    RecordId,
    type StartupFailure,
    Surreal,
    surql,
    Table,
} from "../../../../sdk/src/index.ts";
import { startHookLimit } from "../limits.ts";
import { sessions, streaming, structuredErrors, testOn } from "../server-version.ts";
import { type Server, start } from "./server.ts";

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

const root = { username: "root", password: Redacted.make("root") } as const;
const namespace = Namespace("queries");
let databases = 0;

type Transport = "ws" | "http";
type ClientLayer =
    | Layer.Layer<Surreal | Capability.All, StartupFailure>
    | Layer.Layer<Surreal, StartupFailure>;

const layerOf = (transport: Transport, database: Database): ClientLayer => {
    const config = { namespace, database, auth: Auth.provider(Effect.succeed(root)) };
    return transport === "ws"
        ? Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, config)
        : Surreal.layerHttp(`http://127.0.0.1:${server.port}/rpc`, config);
};

/**
 * Defines the namespace and the database the client selected: a 3.x server needs both. The name is
 * written into the text: a 2.x server takes no parameter where a name goes.
 */
const defined = Effect.gen(function* () {
    const db = yield* Surreal;
    const [name] = yield* db.query("RETURN session::db()");
    yield* db.query(
        `DEFINE NAMESPACE IF NOT EXISTS queries; USE NS queries; DEFINE DATABASE IF NOT EXISTS ${String(name)}`,
    );
});

/** Runs a program against a client of its own, on a fresh database. */
const run = <A, E>(
    transport: Transport,
    program: (db: Surreal["Service"]) => Effect.Effect<A, E, Surreal>,
): Promise<Exit.Exit<A, E | StartupFailure | CallFailure>> =>
    Effect.runPromiseExit(
        Effect.scoped(
            Effect.provide(
                Effect.gen(function* () {
                    yield* defined;
                    return yield* program(yield* Surreal);
                }),
                layerOf(transport, Database(`test${++databases}`)),
            ),
        ),
    );

const value = <A, E>(exit: Exit.Exit<A, E>): A => {
    if (Exit.isSuccess(exit)) return exit.value;
    throw new Error(`expected success, got ${Cause.pretty(exit.cause)}`);
};

/** What the server reports of a statement: how long it took, and no count (ruling 5, `QueryStats`). */
const timed = {
    recordsReceived: -1,
    bytesReceived: -1,
    recordsScanned: -1,
    bytesScanned: -1,
    duration: expect.any(Duration),
};

describe.each(["ws", "http"] as const)("query (2.x query.test.ts), over %s", (transport) => {
    test("every statement's result, a bound query and native dates", async () => {
        const when = new DateTime("2024-01-02T03:04:05Z");
        const got = value(
            await run(transport, (db) =>
                Effect.gen(function* () {
                    const results = yield* db.query("RETURN 1; RETURN 2; RETURN 3");
                    const bound = yield* db.query(surql`RETURN ${"hello"}`);
                    const dates = yield* db.query("RETURN $when", { bindings: { when } });
                    return { results, bound, dates };
                }),
            ),
        );
        expect(got.results).toEqual([1, 2, 3]);
        expect(got.bound).toEqual(["hello"]);
        expect(got.dates).toEqual([when]);
    });

    test("each statement's answer, a failed one among them", async () => {
        const got = value(
            await run(transport, (db) => db.queryAnswers("RETURN 1; THROW 'two'; RETURN 3")),
        );
        expect(got.map((answer) => answer.ok)).toEqual([true, false, true]);
    });

    testOn(streaming)(
        "the rows of a statement, and of one result, as they are streamed",
        async () => {
            if (transport === "http") return; // HTTP has no Capability.Streaming: it does not compile
            const got = value(
                await Effect.runPromiseExit(
                    Effect.scoped(
                        Effect.provide(
                            Effect.gen(function* () {
                                yield* defined;
                                const db = yield* Surreal;
                                yield* db.insert(new Table("n"), {
                                    content: [{ v: 1 }, { v: 2 }, { v: 3 }],
                                });
                                const rows = yield* Stream.runCollect(
                                    db.queryRows("SELECT VALUE v FROM n ORDER BY v"),
                                );
                                const single = yield* Stream.runCollect(db.queryRows("RETURN 7"));
                                return { rows: Array.from(rows), single: Array.from(single) };
                            }),
                            Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {
                                namespace,
                                database: Database(`test${++databases}`),
                                auth: Auth.provider(Effect.succeed(root)),
                            }),
                        ),
                    ),
                ),
            );
            expect(got.rows).toEqual([1, 2, 3]);
            expect(got.single).toEqual([7]);
        },
    );
});

describe.each(["ws", "http"] as const)(
    "several queries as one (2.x query-batch.test.ts), over %s",
    (transport) => {
        test("a list of texts and bound queries runs as one request, each statement in its slot (ruling 11)", async () => {
            const got = value(
                await run(transport, (db) =>
                    db.query([
                        "RETURN 1; RETURN 2 -- a comment at the end",
                        surql`RETURN ${3}`,
                        new BoundQuery("RETURN $four", { four: 4 }),
                    ]),
                ),
            );
            expect(got).toEqual([1, 2, 3, 4]);
        });

        test("a list is a batch, not a transaction: what did not fail stays (ruling 11)", async () => {
            const got = await run(transport, (db) =>
                Effect.gen(function* () {
                    const exit = yield* Effect.exit(
                        db.query(["CREATE person:a", "THROW 'no'", "CREATE person:b"]),
                    );
                    return { exit, kept: yield* db.query("SELECT VALUE id FROM person") };
                }),
            );
            const { exit, kept } = value(got);
            expect(Exit.isFailure(exit)).toBe(true);
            expect(kept).toEqual([[new RecordId("person", "a"), new RecordId("person", "b")]]);
        });

        test("texts and bound queries joined run as one request, each statement in its slot", async () => {
            const got = value(
                await run(transport, (db) =>
                    Effect.gen(function* () {
                        yield* db.set("who", "session");
                        const joined = new BoundQuery("RETURN 1;")
                            .append(surql`RETURN ${2};`)
                            .append("RETURN $who; -- a comment at the end\n")
                            .append(surql`RETURN ${3}`);
                        return yield* db.queryAnswers(joined);
                    }),
                ),
            );
            expect(got).toEqual([
                { ok: true, value: 1, stats: timed },
                { ok: true, value: 2, stats: timed },
                { ok: true, value: "session", stats: timed },
                { ok: true, value: 3, stats: timed },
            ]);
        });

        test("is not atomic: what did not fail stays, and the failure says which statement", async () => {
            const got = value(
                await run(transport, (db) =>
                    Effect.gen(function* () {
                        const answers = yield* db.queryAnswers(
                            "CREATE person:a; THROW 'no'; CREATE person:b",
                        );
                        return { answers, kept: yield* db.query("SELECT VALUE id FROM person") };
                    }),
                ),
            );
            expect(got.answers[1]).toMatchObject({ ok: false, error: { statement: 1 } });
            expect(got.kept).toEqual([[new RecordId("person", "a"), new RecordId("person", "b")]]);
        });

        testOn(structuredErrors)(
            "a query that cannot be parsed fails as a whole, and one binding of two values is refused",
            async () => {
                const got = value(
                    await run(transport, (db) =>
                        Effect.gen(function* () {
                            const unparsed = yield* Effect.flip(
                                db.queryAnswers("RETURN 1; SELEC 2"),
                            );
                            const twice = yield* Effect.flip(
                                db.query(
                                    new BoundQuery("RETURN $x", { x: 1 }).append(
                                        new BoundQuery("; RETURN $x", { x: 2 }),
                                    ),
                                ),
                            );
                            return { unparsed, twice };
                        }),
                    ),
                );
                expect(got.unparsed._tag).toBe("SurrealValidationError");
                expect(got.twice._tag).toBe("SurrealEncodeError");
            },
        );
    },
);

describe.each(["ws", "http"] as const)(
    "the server's errors (2.x structured-errors.test.ts), over %s",
    (transport) => {
        testOn(structuredErrors)(
            "each kind arrives as its tag, with its detail, never read from its text",
            async () => {
                const got = value(
                    await run(transport, (db) =>
                        Effect.gen(function* () {
                            const syntax = yield* Effect.flip(db.query("SELEC * FROM person"));
                            const missing = yield* Effect.flip(
                                db.query("RETURN fn::does_not_exist()"),
                            );
                            const thrown = yield* Effect.flip(
                                db.query("THROW 'custom user error'"),
                            );
                            yield* db.create(new RecordId("person", "dup"));
                            const duplicate = yield* Effect.flip(
                                db.create(new RecordId("person", "dup")),
                            );
                            yield* db.query(
                                "DEFINE TABLE strict SCHEMAFULL; DEFINE FIELD age ON strict TYPE int",
                            );
                            const schema = yield* Effect.flip(
                                db.create(new Table("strict"), { content: { age: "old" } }),
                            );
                            return { syntax, missing, thrown, duplicate, schema };
                        }),
                    ),
                );
                expect(got.syntax._tag).toBe("SurrealValidationError");
                expect(got.missing._tag).toMatch(/^Surreal(NotFound|ServerInternal)Error$/);
                expect(got.thrown).toMatchObject({
                    _tag: "SurrealThrownError",
                    message: "An error occurred: custom user error",
                });
                expect(got.duplicate).toMatchObject({
                    _tag: "SurrealAlreadyExistsError",
                    details: { kind: "Record" },
                });
                expect(got.schema._tag).toMatch(/^Surreal(Validation|ServerInternal)Error$/);
            },
        );

        testOn(structuredErrors)(
            "invalid credentials are refused as SurrealAuthenticationError, by kind",
            async () => {
                const got = value(
                    await run(transport, (db) =>
                        Effect.flip(
                            db.signin({ username: "root", password: Redacted.make("wrong") }),
                        ),
                    ),
                );
                expect(got._tag).toBe("SurrealAuthenticationError");
            },
        );
    },
);

describe.each(["ws", "http"] as const)(
    "serverTimeout (2.x timeout.test.ts), over %s",
    (transport) => {
        const generous = new Duration("30s");
        const tight = new Duration("200ms");

        test("each operation completes within a generous timeout, and VERSION before it is parsed", async () => {
            const got = value(
                await run(transport, (db) =>
                    Effect.gen(function* () {
                        const id = new RecordId("person", 1);
                        const created = yield* db.create(id, {
                            content: { name: "a" },
                            serverTimeout: generous,
                        });
                        const selected = yield* db.select(id, { serverTimeout: generous });
                        const updated = yield* db.update(id, {
                            merge: { n: 1 },
                            serverTimeout: generous,
                        });
                        const inserted = yield* db.insert(new Table("other"), {
                            content: { id: new RecordId("other", 1) },
                            serverTimeout: generous,
                        });
                        const related = yield* db.relate(id, new Table("knows"), id, {
                            serverTimeout: generous,
                        });
                        const versioned = yield* Effect.exit(
                            db.select(new Table("person"), {
                                version: new DateTime(0),
                                serverTimeout: generous,
                            }),
                        );
                        const deleted = yield* db.delete(id, { serverTimeout: generous });
                        return {
                            created,
                            selected,
                            updated,
                            inserted,
                            related,
                            versioned,
                            deleted,
                        };
                    }),
                ),
            );
            expect(got.created).toMatchObject({ name: "a" });
            expect(got.selected).toMatchObject({ name: "a" });
            expect(got.updated).toMatchObject({ n: 1 });
            expect(got.inserted).toHaveLength(1);
            expect(got.related).toMatchObject({ in: new RecordId("person", 1) });
            // A store that keeps no versions refuses VERSION as a server error, never as unparsed.
            if (Exit.isFailure(got.versioned)) {
                const found = Cause.findErrorOption(got.versioned.cause);
                expect(found._tag === "Some" ? found.value._tag : "none").not.toBe(
                    "SurrealValidationError",
                );
            }
            // DELETE of one record answers the record it deleted, as 2.2.2 does.
            expect(got.deleted).toMatchObject({ id: new RecordId("person", 1), n: 1 });
        });

        testOn(structuredErrors)(
            "a statement that runs past its timeout fails as a timed-out query",
            async () => {
                const got = value(
                    await run(transport, (db) =>
                        Effect.gen(function* () {
                            yield* db.query(
                                "DEFINE EVENT slow ON TABLE slow WHEN true THEN { sleep(2s) }",
                            );
                            return yield* Effect.flip(
                                db.create(new Table("slow"), { content: {}, serverTimeout: tight }),
                            );
                        }),
                    ),
                );
                expect(got).toMatchObject({
                    _tag: "SurrealQueryError",
                    details: { kind: "TimedOut" },
                });
            },
        );
    },
);

describe("sessions (2.x sessions.test.ts), over WebSocket", () => {
    testOn(sessions)(
        "the default session has no id, a new one and a fork have their own, and close",
        async () => {
            const got = value(
                await Effect.runPromiseExit(
                    Effect.scoped(
                        Effect.provide(
                            Effect.gen(function* () {
                                yield* defined;
                                const db = yield* Surreal;
                                yield* db.set("who", "root");
                                const scope = yield* Scope.make();
                                const other = yield* Scope.provide(
                                    db.newSession({
                                        namespace,
                                        auth: Auth.provider(Effect.succeed(root)),
                                    }),
                                    scope,
                                );
                                const fork = yield* Scope.provide(db.fork, scope);
                                yield* other.set("who", "other");
                                const isolated = {
                                    mine: yield* db.query("RETURN $who"),
                                    other: yield* other.query("RETURN $who"),
                                    fork: yield* fork.query("RETURN $who"),
                                };
                                const ids = [db.id, other.id !== undefined, fork.id !== other.id];
                                yield* Scope.close(scope, Exit.void);
                                const closed = [yield* other.closed, yield* fork.closed];
                                return { isolated, ids, closed };
                            }),
                            Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {
                                namespace,
                                database: Database(`test${++databases}`),
                                auth: Auth.provider(Effect.succeed(root)),
                            }),
                        ),
                    ),
                ),
            );
            expect(got.isolated).toEqual({ mine: ["root"], other: ["other"], fork: ["root"] });
            expect(got.ids).toEqual([undefined, true, true]);
            expect(got.closed).toEqual([true, true]);
        },
    );
});

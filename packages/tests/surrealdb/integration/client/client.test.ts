/**
 * Integration tests of the client against a real server (`server-answers` in `v3/TYPES.md`):
 * every operation of the connection and the session, over WebSocket and over HTTP. What a type
 * proves is not tested here; this is what only a server can say: the SurrealQL the client builds
 * is the one the server runs, the server's errors are read into their tags, and the session's
 * state is kept across calls.
 *
 * Needs the `surreal` binary, so it is under `integration/`, which `bun run v3:unit` does not
 * run, and `bun run v3:integration` does.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
    AccessName,
    AccessToken,
    Auth,
    BoundQuery,
    type CallFailure,
    type Capability,
    Database,
    Duration,
    Namespace,
    RecordId,
    type StartupFailure,
    Surreal,
    statement,
    surql,
    Table,
} from "../../../../sdk/src/index.ts";
import { startHookLimit } from "../limits.ts";
import { returnIsLast, sessions, streaming, structuredErrors, testOn } from "../server-version.ts";
import { type Server, start } from "./server.ts";

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

const root = { username: "root", password: Redacted.make("root") } as const;
const namespace = Namespace("client");

/** A database of its own for each test, so that tests do not see each other's records. */
let databases = 0;
const freshDatabase = () => Database(`test${++databases}`);

type Transport = "ws" | "http";
type ClientLayer =
    | Layer.Layer<Surreal | Capability.All, StartupFailure>
    | Layer.Layer<Surreal, StartupFailure>;

const layerOf = (transport: Transport, database: Database): ClientLayer =>
    transport === "ws"
        ? Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {
              namespace,
              database,
              auth: Auth.provider(Effect.succeed(root)),
          })
        : Surreal.layerHttp(`http://127.0.0.1:${server.port}/rpc`, {
              namespace,
              database,
              auth: Auth.provider(Effect.succeed(root)),
          });

/**
 * Defines the namespace and the database the client selected: a 3.x server needs both. The name is
 * written into the text: a 2.x server takes no parameter where a name goes.
 */
const defined = Effect.gen(function* () {
    const db = yield* Surreal;
    const [name] = yield* db.query("RETURN session::db()");
    yield* db.query(
        `DEFINE NAMESPACE IF NOT EXISTS client; USE NS client; DEFINE DATABASE IF NOT EXISTS ${String(name)}`,
    );
});

/** Runs a program against a client of its own, on a fresh database. */
const run = <A, E>(
    transport: Transport,
    program: Effect.Effect<A, E, Surreal>,
): Promise<Exit.Exit<A, E | StartupFailure | CallFailure>> =>
    Effect.runPromiseExit(
        Effect.scoped(
            Effect.provide(Effect.andThen(defined, program), layerOf(transport, freshDatabase())),
        ),
    );

const built = Effect.gen(function* () {
    yield* Surreal;
});

/** What the server reports of a statement: how long it took, and no count (ruling 5, `QueryStats`). */
const timed = {
    recordsReceived: -1,
    bytesReceived: -1,
    recordsScanned: -1,
    bytesScanned: -1,
    duration: expect.any(Duration),
};

const value = <A, E>(exit: Exit.Exit<A, E>): A => {
    if (Exit.isSuccess(exit)) return exit.value;
    throw new Error(`expected success, got ${Cause.pretty(exit.cause)}`);
};

const failure = <A, E>(exit: Exit.Exit<A, E>): E => {
    if (Exit.isFailure(exit)) {
        const found = Cause.findErrorOption(exit.cause);
        if (found._tag === "Some") return found.value;
    }
    throw new Error("expected a typed failure");
};

const person = new Table("person");
const Person = Schema.Struct({ id: Schema.instanceOf(RecordId), name: Schema.String });

describe.each(["ws", "http"] as const)("over %s", (transport) => {
    test("query answers one entry per statement, with its bindings", async () => {
        const exit = await run(
            transport,
            Effect.gen(function* () {
                const db = yield* Surreal;
                return yield* db.query("RETURN 1; RETURN $n", { bindings: { n: 2 } });
            }),
        );
        expect(value(exit)).toEqual([1, 2]);
    });

    test("query decodes the whole answer with a decoder", async () => {
        const exit = await run(
            transport,
            Effect.gen(function* () {
                const db = yield* Surreal;
                return yield* db.query(surql`RETURN ${"a"}`, {
                    decoder: Schema.Tuple([Schema.String]),
                });
            }),
        );
        expect(value(exit)).toEqual(["a"]);
    });

    test("a decoder that does not fit fails with SurrealDecodeError", async () => {
        const exit = await run(
            transport,
            Effect.gen(function* () {
                const db = yield* Surreal;
                return yield* db.query("RETURN 1", { decoder: Schema.Tuple([Schema.String]) });
            }),
        );
        expect(failure(exit)).toMatchObject({ _tag: "SurrealDecodeError", statement: 0 });
    });

    testOn(structuredErrors)(
        "a failed statement is the server's error, naming the statement",
        async () => {
            const exit = await run(
                transport,
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    return yield* db.query("RETURN 1; THROW 'no'");
                }),
            );
            expect(failure(exit)).toMatchObject({ _tag: "SurrealThrownError", statement: 1 });
        },
    );

    test("a binding given two values is refused before anything is sent", async () => {
        const exit = await run(
            transport,
            Effect.gen(function* () {
                const db = yield* Surreal;
                return yield* db.query(new BoundQuery("RETURN $a", { a: 1 }), {
                    bindings: { a: 2 },
                });
            }),
        );
        expect(failure(exit)).toMatchObject({ _tag: "SurrealEncodeError", path: "bindings.a" });
    });

    test("create, select, update, upsert and delete a record", async () => {
        const id = new RecordId("person", "ada");
        const exit = await run(
            transport,
            Effect.gen(function* () {
                const db = yield* Surreal;
                const created = yield* db.create(id, {
                    content: { name: "Ada" },
                    decoder: Person,
                });
                const selected = yield* db.select(id, { decoder: Person });
                const updated = yield* db.update(id, { content: { name: "Ada L." } });
                const upserted = yield* db.upsert(new RecordId("person", "bob"), {
                    content: { name: "Bob" },
                });
                const all = yield* db.select(person);
                const deleted = yield* db.delete(id);
                const after = yield* db.select(person);
                return { created, selected, updated, upserted, all, deleted, after };
            }),
        );
        const got = value(exit);
        expect(got.created.name).toBe("Ada");
        expect(got.created.id.equals(id)).toBe(true);
        expect(got.selected.name).toBe("Ada");
        expect(got.updated).toMatchObject({ name: "Ada L." });
        expect(got.upserted).toMatchObject({ name: "Bob" });
        expect(Array.isArray(got.all) && got.all.length).toBe(2);
        expect(got.after).toHaveLength(1);
    });

    test("create on a table with no content makes a record", async () => {
        const exit = await run(
            transport,
            Effect.gen(function* () {
                const db = yield* Surreal;
                return yield* db.create(person);
            }),
        );
        expect(value(exit)).toHaveLength(1);
    });

    test("insert writes every record of its content", async () => {
        const exit = await run(
            transport,
            Effect.gen(function* () {
                const db = yield* Surreal;
                return yield* db.insert(person, {
                    content: [{ name: "Ada" }, { name: "Bob" }],
                    decoder: Schema.Array(Person),
                });
            }),
        );
        expect(value(exit).map((p) => p.name)).toEqual(["Ada", "Bob"]);
    });

    testOn(structuredErrors)(
        "a record that exists already is SurrealAlreadyExistsError",
        async () => {
            const id = new RecordId("person", "dup");
            const exit = await run(
                transport,
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.create(id);
                    return yield* db.create(id);
                }),
            );
            expect(failure(exit)).toMatchObject({ _tag: "SurrealAlreadyExistsError" });
        },
    );

    test("relate makes an edge with its content", async () => {
        const ada = new RecordId("person", "ada");
        const bob = new RecordId("person", "bob");
        const exit = await run(
            transport,
            Effect.gen(function* () {
                const db = yield* Surreal;
                yield* db.create(ada);
                yield* db.create(bob);
                return yield* db.relate(ada, new Table("knows"), bob, { content: { since: 1 } });
            }),
        );
        expect(value(exit)).toMatchObject({ in: ada, out: bob, since: 1 });
    });

    test("run calls a function with its arguments as bindings", async () => {
        const exit = await run(
            transport,
            Effect.gen(function* () {
                const db = yield* Surreal;
                const sum = yield* db.run("math::sum", [[1, 2, 3]], { decoder: Schema.Number });
                const none = yield* db.run("time::now");
                return { sum, none };
            }),
        );
        const got = value(exit);
        expect(got.sum).toBe(6);
        expect(got.none).toBeDefined();
    });

    test("run refuses a name that is not a function's, before anything is sent", async () => {
        const exit = await run(
            transport,
            Effect.gen(function* () {
                const db = yield* Surreal;
                return yield* db.run("1; REMOVE NS client", []);
            }),
        );
        expect(failure(exit)).toMatchObject({ _tag: "SurrealEncodeError", path: "name" });
    });

    test("execute binds, sends once, decodes and classifies", async () => {
        class Denied {
            readonly _tag = "Denied";
        }
        const byName = statement({
            text: "SELECT * FROM ONLY $id; THROW 'nope'",
            bind: (id: RecordId) => ({ ok: true, value: { id } }) as const,
            decode: (results) => ({ ok: true, value: results.length }) as const,
            classify: () => new Denied(),
        });
        const counting = statement({
            text: "RETURN $a + $b",
            bind: (a: number, b: number) => ({ ok: true, value: { a, b } }) as const,
            decode: (results) => Schema.decodeUnknownEffect(Schema.Tuple([Schema.Number]))(results),
            classify: false,
        });
        const exit = await run(
            transport,
            Effect.gen(function* () {
                const db = yield* Surreal;
                const sum = yield* db.execute(counting, 1, 2);
                const denied = yield* Effect.flip(db.execute(byName, new RecordId("person", "x")));
                return { sum, denied };
            }),
        );
        const got = value(exit);
        expect(got.sum).toEqual([3]);
        expect(got.denied).toBeInstanceOf(Denied);
    });

    testOn(streaming)("queryRows streams the rows of one statement", async () => {
        if (transport === "http") return; // HTTP has no Capability.Streaming: it does not compile
        const exit = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.provide(
                    Effect.gen(function* () {
                        yield* defined;
                        const db = yield* Surreal;
                        yield* db.insert(person, { content: [{ name: "a" }, { name: "b" }] });
                        return yield* Stream.runCollect(
                            db.queryRows("SELECT name FROM person ORDER BY name", {
                                decoder: Schema.Struct({ name: Schema.String }),
                            }),
                        );
                    }),
                    Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {
                        namespace,
                        database: freshDatabase(),
                        auth: Auth.provider(Effect.succeed(root)),
                    }),
                ),
            ),
        );
        expect(Array.from(value(exit)).map((row) => row.name)).toEqual(["a", "b"]);
    });

    test("use, set and unset change the session", async () => {
        const other = freshDatabase();
        const exit = await run(
            transport,
            Effect.gen(function* () {
                const db = yield* Surreal;
                yield* db.set("greeting", "hello");
                const set = yield* db.query("RETURN $greeting");
                yield* db.unset("greeting");
                const unset = yield* db.query("RETURN $greeting");
                yield* db.use({ database: other });
                const selected = yield* db.query("RETURN session::db()");
                return { set, unset, selected };
            }),
        );
        const got = value(exit);
        expect(got.set).toEqual(["hello"]);
        expect(got.unset).toEqual([undefined]);
        expect(got.selected).toEqual([other]);
    });

    testOn({
        from: "3.3.0",
        reason: "the server answers a refused record sign-in with no kind of error",
    })("signin, signup, authenticate and invalidate", async () => {
        const exit = await run(
            transport,
            Effect.gen(function* () {
                const db = yield* Surreal;
                yield* db.query(`
                    DEFINE TABLE user SCHEMALESS PERMISSIONS FOR select WHERE id = $auth.id;
                    DEFINE ACCESS account ON DATABASE TYPE RECORD
                        SIGNUP (CREATE user SET name = $name, pass = crypto::argon2::generate($pass))
                        SIGNIN (SELECT * FROM user WHERE name = $name AND crypto::argon2::compare(pass, $pass));
                `);
                const ns = namespace;
                const database = yield* Effect.map(db.query("RETURN session::db()"), ([name]) =>
                    Database(String(name)),
                );
                const credentials = {
                    access: AccessName("account"),
                    namespace: ns,
                    database,
                    variables: { name: "ada", pass: "secret" },
                };
                const signedUp = yield* db.signup(credentials);
                const signedIn = yield* db.signin(credentials);
                const me = yield* db.query("SELECT VALUE name FROM user");
                const record = yield* db.auth({ decoder: Schema.Struct({ name: Schema.String }) });
                yield* db.invalidate;
                // A 3.x server refuses an anonymous session by default.
                const anonymous = yield* Effect.flip(db.query("SELECT VALUE name FROM user"));
                yield* db.authenticate(signedIn.access);
                const again = yield* db.query("SELECT VALUE name FROM user");
                const refused = yield* Effect.flip(
                    db.signin({ ...credentials, variables: { name: "ada", pass: "wrong" } }),
                );
                const badToken = yield* Effect.flip(
                    db.authenticate(AccessToken(Redacted.make("not-a-token"))),
                );
                return { signedUp, signedIn, me, record, anonymous, again, refused, badToken };
            }),
        );
        const got = value(exit);
        expect(Redacted.isRedacted(got.signedUp.access)).toBe(true);
        // A token does not print: neither as text nor as JSON.
        expect(String(got.signedIn.access)).not.toContain(".");
        expect(JSON.stringify(got.signedIn)).not.toContain(".");
        expect(got.me).toEqual([["ada"]]);
        expect(got.record.name).toBe("ada");
        expect(got.anonymous._tag).toBe("SurrealNotAllowedError");
        expect(got.again).toEqual([["ada"]]);
        // SurrealDB 3.3 answers a record sign-in that matched nothing with `NotFound`.
        expect(got.refused._tag).toBe("SurrealAuthenticationError");
        expect(got.badToken._tag).toBe("SurrealAuthenticationError");
    });

    test("version and health", async () => {
        const exit = await run(
            transport,
            Effect.gen(function* () {
                const db = yield* Surreal;
                const version = yield* db.version;
                yield* db.health;
                const status = yield* db.status.current;
                return { version, status };
            }),
        );
        const got = value(exit);
        // Every server names itself `surrealdb-<major>.<minor>.<patch>`, the floor 2.1.0 too.
        expect(got.version).toMatch(/^surrealdb-\d+\.\d+\.\d+/);
        expect(got.status).toBe("connected");
    });

    testOn(structuredErrors)("a rejected sign-in fails the layer at once", async () => {
        const url = server.port;
        const layer =
            transport === "ws"
                ? Surreal.layerWebSocket(`ws://127.0.0.1:${url}/rpc`, {
                      auth: Auth.provider(
                          Effect.succeed({ username: "root", password: Redacted.make("wrong") }),
                      ),
                  })
                : Surreal.layerHttp(`http://127.0.0.1:${url}/rpc`, {
                      auth: Auth.provider(
                          Effect.succeed({ username: "root", password: Redacted.make("wrong") }),
                      ),
                  });
        const exit = await Effect.runPromiseExit(Effect.scoped(Effect.provide(built, layer)));
        expect(failure(exit)._tag).toBe("SurrealAuthenticationError");
    });

    test("an address that does not answer fails the layer", async () => {
        const layer =
            transport === "ws"
                ? // The default schedule never gives up (2.2.2's), so this one gives up after
                  // one more attempt, and the start fails with the dial's error.
                  Surreal.layerWebSocket("ws://127.0.0.1:1/rpc", {
                      reconnect: Schedule.recurs(1),
                  })
                : Surreal.layerHttp("http://127.0.0.1:1/rpc");
        const exit = await Effect.runPromiseExit(Effect.scoped(Effect.provide(built, layer)));
        expect(failure(exit)._tag).toBe("SurrealConnectError");
    });
});

describe("sessions over WebSocket", () => {
    testOn(sessions)(
        "a new session has its own state, and is detached with its scope",
        async () => {
            const database = freshDatabase();
            const exit = await Effect.runPromiseExit(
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
                                    database,
                                    variables: { who: "other" },
                                    auth: Auth.provider(Effect.succeed(root)),
                                }),
                                scope,
                            );
                            const mine = yield* db.query("RETURN $who");
                            const theirs = yield* other.query("RETURN $who");
                            yield* Scope.close(scope, Exit.void);
                            const closed = yield* Effect.flip(other.query("RETURN 1"));
                            return { mine, theirs, closed };
                        }),
                        Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {
                            namespace,
                            database,
                            auth: Auth.provider(Effect.succeed(root)),
                        }),
                    ),
                ),
            );
            const got = value(exit);
            expect(got.mine).toEqual(["root"]);
            expect(got.theirs).toEqual(["other"]);
            expect(got.closed).toMatchObject({
                _tag: "SurrealUsageError",
                reason: "session-closed",
            });
        },
    );
});

/** The client over WebSocket with every capability, on a fresh database. */
const wsLayer = (database: Database) =>
    Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {
        namespace,
        database,
        auth: Auth.provider(Effect.succeed(root)),
    });

/** Runs a program against a WebSocket client of its own, on a fresh database. */
const runWs = <A, E>(program: Effect.Effect<A, E, Surreal | Capability.All | Scope.Scope>) =>
    Effect.runPromiseExit(
        Effect.scoped(Effect.provide(Effect.andThen(defined, program), wsLayer(freshDatabase()))),
    );

describe("transactions and live queries through the client's own layer, over WebSocket", () => {
    testOn(sessions)(
        "native run uses its own session and a bound function query rolls back",
        async () => {
            const exit = await runWs(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query(
                        "DEFINE FUNCTION fn::local() { RETURN 1; }; DEFINE NAMESPACE run_other",
                    );
                    const other = yield* db.newSession({
                        namespace: Namespace("run_other"),
                        database: Database("separate"),
                        auth: Auth.provider(Effect.succeed(root)),
                    });
                    // SurrealDB 3.0.0 can create the selected database on session setup.
                    yield* other.query(
                        "DEFINE DATABASE IF NOT EXISTS separate; DEFINE FUNCTION fn::local() { RETURN 2; }",
                    );
                    const first = yield* db.run("fn::local", [], { decoder: Schema.Number });
                    const second = yield* other.run("fn::local", [], { decoder: Schema.Number });
                    yield* db.query(
                        "CREATE sample:one SET n=1; DEFINE FUNCTION fn::write($n: int) { UPDATE sample:one SET n=$n; RETURN $n; }",
                    );
                    const cancelled = yield* Effect.flip(
                        db.withTransaction((tx) =>
                            Effect.gen(function* () {
                                const [value] = yield* tx.query(surql`RETURN fn::write(${42})`);
                                const [staged] = yield* tx.query(
                                    "SELECT VALUE n FROM ONLY sample:one",
                                );
                                return yield* Effect.fail({ value, staged });
                            }),
                        ),
                    );
                    const [after] = yield* db.query("SELECT VALUE n FROM ONLY sample:one");
                    return { first, second, cancelled, after };
                }),
            );
            expect(value(exit)).toEqual({
                first: 1,
                second: 2,
                cancelled: { value: 42, staged: 42 },
                after: 1,
            });
        },
    );

    testOn(returnIsLast)(
        "transaction([...]) applies the batch and answers each query's result",
        async () => {
            const exit = await runWs(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const results = yield* db.transaction(["CREATE batch:1 SET n = 1", "RETURN 2"]);
                    const after = yield* db.query("SELECT VALUE n FROM batch");
                    return { results, after };
                }),
            );
            const got = value(exit);
            expect(got.results).toHaveLength(2);
            expect(got.after).toEqual([[1]]);
        },
    );

    testOn(sessions)(
        "withTransaction commits what its body wrote, and cancels a body that fails",
        async () => {
            const exit = await runWs(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query("DEFINE TABLE kept; DEFINE TABLE dropped");
                    yield* db.withTransaction((tx) => tx.query("CREATE kept:1"));
                    const refused = yield* Effect.flip(
                        db.withTransaction((tx) =>
                            Effect.andThen(
                                tx.query("CREATE dropped:1"),
                                Effect.fail("no" as const),
                            ),
                        ),
                    );
                    const kept = yield* db.query("SELECT VALUE id FROM kept");
                    const dropped = yield* db.query("SELECT VALUE id FROM dropped");
                    return { refused, kept, dropped };
                }),
            );
            const got = value(exit);
            expect(got.refused).toBe("no");
            expect(got.kept).toEqual([[new RecordId("kept", 1)]]);
            expect(got.dropped).toEqual([[]]);
        },
    );

    test("a live query's notifications reach its stream through the transport", async () => {
        const exit = await runWs(
            Effect.gen(function* () {
                const db = yield* Surreal;
                yield* db.query("DEFINE TABLE watched");
                const handle = yield* db.live(new Table("watched"));
                yield* db.query("CREATE watched:1 SET n = 1");
                return yield* Stream.runCollect(Stream.take(handle.events, 1));
            }),
        );
        const [event] = Array.from(value(exit));
        expect(event).toMatchObject({ action: "CREATE", id: new RecordId("watched", 1) });
    });
});

describe.each(["ws", "http"] as const)("the answers of every statement, over %s", (transport) => {
    testOn(structuredErrors)("a failed statement does not fail the others' answers", async () => {
        const exit = await run(
            transport,
            Effect.gen(function* () {
                const db = yield* Surreal;
                return yield* db.queryAnswers("RETURN 1; THROW 'no'; RETURN $n", {
                    bindings: { n: 3 },
                });
            }),
        );
        const answers = value(exit);
        expect(answers).toHaveLength(3);
        expect(answers[0]).toEqual({ ok: true, value: 1, stats: timed });
        expect(answers[1]).toMatchObject({
            ok: false,
            error: { _tag: "SurrealThrownError", statement: 1 },
            stats: timed,
        });
        expect(answers[2]).toEqual({ ok: true, value: 3, stats: timed });
    });

    testOn({
        from: "3.1.0",
        reason: "the server runs the statement after a failed transaction block instead of answering it as not run",
    })("a statement of a failed transaction block is answered as not run", async () => {
        const exit = await run(
            transport,
            Effect.gen(function* () {
                const db = yield* Surreal;
                return yield* db.queryAnswers(
                    "BEGIN; CREATE person:a; THROW 'no'; COMMIT; SELECT * FROM person",
                );
            }),
        );
        const answers = value(exit);
        // The block failed as a whole: its statements are answered as not run, the cause as
        // itself, and nothing it wrote was kept, so the table was never made.
        const notRun = {
            ok: false,
            error: { _tag: "SurrealQueryError", details: { kind: "NotExecuted" } },
        };
        expect(answers[1]).toMatchObject(notRun);
        expect(answers[2]).toMatchObject({ ok: false, error: { _tag: "SurrealThrownError" } });
        expect(answers[3]).toMatchObject(notRun);
        expect(answers[4]).toMatchObject({ ok: false, error: { _tag: "SurrealNotFoundError" } });
    });
});

describe("a stream of several statements, over WebSocket", () => {
    testOn(streaming)(
        "gives every statement's chunks, a failure among them, in order",
        async () => {
            const exit = await runWs(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.insert(person, { content: [{ name: "a" }, { name: "b" }] });
                    return yield* Stream.runCollect(
                        db.queryStream(
                            "SELECT name FROM person ORDER BY name; THROW 'no'; RETURN 3",
                        ),
                    );
                }),
            );
            const chunks = Array.from(value(exit));
            const rows = chunks.flatMap((chunk) =>
                chunk.kind === "rows" ? chunk.rows : chunk.kind === "single" ? [chunk.value] : [],
            );
            expect(rows).toContainEqual({ name: "a" });
            expect(rows).toContainEqual({ name: "b" });
            expect(rows).toContain(3);
            const failed = chunks.filter((chunk) => chunk.kind === "failed");
            expect(failed).toHaveLength(1);
            expect(failed[0]).toMatchObject({
                statement: 1,
                error: { _tag: "SurrealThrownError" },
            });
            // Each statement's chunks come before the next statement's.
            const order = chunks.map((chunk) => chunk.statement);
            expect(order).toEqual([...order].sort((a, b) => a - b));
        },
    );
});

describe("a detached session, over WebSocket", () => {
    testOn(sessions)("starts no transaction and registers no live query", async () => {
        const exit = await runWs(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const scope = yield* Scope.make();
                const other = yield* Scope.provide(
                    db.newSession({ namespace, auth: Auth.provider(Effect.succeed(root)) }),
                    scope,
                );
                yield* Scope.close(scope, Exit.void);
                const batch = yield* Effect.flip(other.transaction(["RETURN 1"]));
                const interactive = yield* Effect.flip(
                    other.withTransaction((tx) => tx.query("RETURN 1")),
                );
                return { batch, interactive };
            }),
        );
        const got = value(exit);
        expect(got.batch).toMatchObject({ _tag: "SurrealUsageError", reason: "session-closed" });
        expect(got.interactive).toMatchObject({
            _tag: "SurrealUsageError",
            reason: "session-closed",
        });
    });
});

describe.each(["ws", "http"] as const)("what a session shows and reset, over %s", (transport) => {
    testOn(structuredErrors)(
        "the session's selection and variables are read, and reset clears them",
        async () => {
            const exit = await run(
                transport,
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.set("who", "ada");
                    const before = {
                        namespace: yield* db.namespace,
                        variables: yield* db.variables,
                        token: (yield* db.accessToken) !== undefined,
                    };
                    yield* db.reset;
                    const after = {
                        namespace: yield* db.namespace,
                        variables: yield* db.variables,
                        token: (yield* db.accessToken) !== undefined,
                    };
                    // The server forgot the sign-in too: the session is anonymous again.
                    const refused = yield* Effect.flip(db.query("RETURN $who"));
                    return { before, after, refused };
                }),
            );
            const got = value(exit);
            expect(got.before).toEqual({ namespace, variables: { who: "ada" }, token: true });
            expect(got.after).toEqual({ namespace: undefined, variables: {}, token: false });
            expect(got.refused).toMatchObject({ _tag: "SurrealNotAllowedError" });
        },
    );
});

describe("fork, over WebSocket", () => {
    testOn(sessions)(
        "a fork has this session's selection, variables and sign-in, and its own state after",
        async () => {
            const exit = await runWs(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.set("who", "root");
                    const forked = yield* db.fork;
                    // Signed in as root: a query an anonymous session is refused is answered.
                    const inherited = yield* forked.query("RETURN [$who, session::ns()]");
                    yield* forked.set("who", "fork");
                    const mine = yield* db.query("RETURN $who");
                    return { inherited, mine, id: forked.id !== undefined };
                }),
            );
            const got = value(exit);
            expect(got.inherited).toEqual([["root", "client"]]);
            expect(got.mine).toEqual(["root"]);
            expect(got.id).toBe(true);
        },
    );
});

describe.each(["ws", "http"] as const)(
    "the clauses of the record operations, over %s",
    (transport) => {
        test("select with fields, a condition, an order of its own, start, limit and value", async () => {
            const exit = await run(
                transport,
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.insert(person, {
                        content: [
                            { id: new RecordId("person", "a"), name: "a", age: 10 },
                            { id: new RecordId("person", "b"), name: "b", age: 20 },
                            { id: new RecordId("person", "c"), name: "c", age: 30 },
                        ],
                    });
                    const adults = yield* db.select(person, {
                        fields: ["name"],
                        where: surql`age >= ${20}`,
                    });
                    const limited = yield* db.select(person, { start: 1, limit: 1 });
                    const name = yield* db.select(new RecordId("person", "c"), { value: "name" });
                    return { adults, limited, name };
                }),
            );
            const got = value(exit);
            expect(got.adults).toEqual(expect.arrayContaining([{ name: "b" }, { name: "c" }]));
            expect(got.adults).toHaveLength(2);
            expect(got.limited).toHaveLength(1);
            expect(got.name).toBe("c");
        });

        testOn({
            from: "3.1.0",
            reason: "the server refuses UPDATE ONLY of a record with PATCH, which 2.2.2 sent as well",
        })(
            "merge, replace and patch write a record each their own way; output says what is answered",
            async () => {
                const ada = new RecordId("person", "ada");
                const exit = await run(
                    transport,
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        yield* db.create(ada, { content: { name: "Ada", age: 36 } });
                        const merged = yield* db.update(ada, { merge: { age: 37 } });
                        const patched = yield* db.update(ada, {
                            patch: [{ op: "replace", path: "/name", value: "Ada L." }],
                        });
                        const replaced = yield* db.upsert(ada, { replace: { name: "A" } });
                        const none = yield* db.update(ada, { merge: { age: 1 }, output: "none" });
                        const before = yield* db.delete(ada, { output: "before" });
                        return { merged, patched, replaced, none, before };
                    }),
                );
                const got = value(exit);
                expect(got.merged).toMatchObject({ name: "Ada", age: 37 });
                expect(got.patched).toMatchObject({ name: "Ada L.", age: 37 });
                expect(got.replaced).toEqual({ id: ada, name: "A" });
                expect(got.none).toBeUndefined();
                expect(got.before).toMatchObject({ name: "A", age: 1 });
            },
        );

        test("an update with a condition writes only what it matches", async () => {
            const exit = await run(
                transport,
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.insert(person, {
                        content: [
                            { name: "a", age: 1 },
                            { name: "b", age: 2 },
                        ],
                    });
                    yield* db.update(person, { merge: { old: true }, where: surql`age > ${1}` });
                    return yield* db.query("SELECT VALUE name FROM person WHERE old = true");
                }),
            );
            expect(value(exit)).toEqual([["b"]]);
        });

        testOn(structuredErrors)(
            "insert ignore leaves a record that exists, where a plain insert fails",
            async () => {
                const ada = new RecordId("person", "ada");
                const exit = await run(
                    transport,
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        yield* db.create(ada, { content: { name: "Ada" } });
                        yield* db.insert(person, {
                            content: [{ id: ada, name: "other" }],
                            ignore: true,
                        });
                        const plain = yield* Effect.flip(
                            db.insert(person, { content: [{ id: ada, name: "other" }] }),
                        );
                        return { kept: yield* db.select(ada), plain };
                    }),
                );
                const got = value(exit);
                expect(got.kept).toMatchObject({ name: "Ada" });
                expect(got.plain).toMatchObject({ _tag: "SurrealAlreadyExistsError" });
            },
        );

        test("insert relation makes edges, and a server timeout is sent as SurrealQL's", async () => {
            const exit = await run(
                transport,
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const a = new RecordId("person", "a");
                    const b = new RecordId("person", "b");
                    yield* db.insert(person, { content: [{ id: a }, { id: b }] });
                    yield* db.insert(new Table("knows"), {
                        content: [{ in: a, out: b }],
                        relation: true,
                    });
                    return yield* db.select(new Table("knows"), {
                        fields: ["in", "out"],
                        serverTimeout: new Duration("5s"),
                    });
                }),
            );
            expect(value(exit)).toEqual([
                { in: new RecordId("person", "a"), out: new RecordId("person", "b") },
            ]);
        });
    },
);

describe("the transport's own options reach it", () => {
    test("layerWebSocket dials with the given dial, and layerHttp fetches with the given fetch", async () => {
        let dialed = 0;
        let fetched = 0;
        const database = freshDatabase();
        const ws = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.provide(
                    Effect.andThen(
                        defined,
                        Effect.gen(function* () {
                            return yield* (yield* Surreal).query("RETURN 1");
                        }),
                    ),
                    Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {
                        namespace,
                        database,
                        auth: Auth.provider(Effect.succeed(root)),
                        transport: {
                            dial: (url, offer) => {
                                dialed += 1;
                                return new WebSocket(url, [...offer]);
                            },
                            heartbeat: { interval: 60_000, timeout: 10_000 },
                        },
                    }),
                ),
            ),
        );
        const http = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.provide(
                    Effect.andThen(
                        defined,
                        Effect.gen(function* () {
                            return yield* (yield* Surreal).query("RETURN 1");
                        }),
                    ),
                    Surreal.layerHttp(`http://127.0.0.1:${server.port}/rpc`, {
                        namespace,
                        database,
                        auth: Auth.provider(Effect.succeed(root)),
                        transport: {
                            fetch: (input, init) => {
                                fetched += 1;
                                return fetch(input, init);
                            },
                        },
                    }),
                ),
            ),
        );
        expect(value(ws)).toEqual([1]);
        expect(value(http)).toEqual([1]);
        expect(dialed).toBe(1);
        expect(fetched).toBeGreaterThan(0);
    });
});

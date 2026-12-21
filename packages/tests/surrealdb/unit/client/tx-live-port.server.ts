/**
 * The 2.x server tests of transactions and live queries, ported to 3.0 and run through the
 * client's own layers on every target that can run them (`integration/harness.ts`): a batch over
 * WebSocket, HTTP and both engines, an interactive transaction and a live query where the target
 * has the capability. Ported from `packages/tests/surrealdb/integration/transactions.test.ts`,
 * `abort-transactions.test.ts`, `query/live.test.ts`, `abort-live.test.ts` and
 * `abort-live-credentials.test.ts`; `v3/PARITY.md` says, for each, what became of the tests that
 * are not here.
 *
 * It needs a server, so its name does not end in `.test.ts`; run it by its path from
 * `packages/tests/surrealdb`:
 *
 *     bun test ./unit/client/tx-live-port.server.ts
 */
import { expect } from "bun:test";
import {
    BoundQuery,
    LiveQueryId,
    RecordId,
    Surreal,
    SurrealAlreadyExistsError,
    SurrealEncodeError,
    surql,
    Table,
    Uuid,
} from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { run, suite, Target } from "../../integration/harness.ts";
import {
    returnIsLast,
    serverBefore,
    sessions,
    structuredErrors,
} from "../../integration/server-version.ts";
import { failureOf } from "./tx-live-fakes.ts";

/** The ids of every record of a table, in order. */
const idsOf = (table: string) =>
    Effect.gen(function* () {
        const db = yield* Surreal;
        const [ids] = yield* db.query(`SELECT VALUE id FROM ${table} ORDER BY id`);
        return ids;
    });

/** Defines the tables a test reads: a server of 3.x refuses to read one that does not exist. */
const tables = (...names: ReadonlyArray<string>) =>
    Effect.gen(function* () {
        const db = yield* Surreal;
        yield* db.query(names.map((name) => `DEFINE TABLE IF NOT EXISTS ${name};`).join(" "));
    });

// ---------------------------------------------------------------------------------------------
// transaction([...]): from `integration/transactions.test.ts` and `abort-transactions.test.ts`
// ---------------------------------------------------------------------------------------------

run(
    suite({
        name: "transaction([...]), ported",
        tests: [
            {
                name: "commits every query, and answers the result of each statement",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("person");
                    const results = yield* db.transaction([
                        "CREATE person:1 SET name = 'Ada'",
                        surql`CREATE person:2 SET name = ${"Grace"}`,
                    ]);
                    expect(results).toMatchObject([[{ name: "Ada" }], [{ name: "Grace" }]]);
                    expect(yield* idsOf("person")).toStrictEqual([
                        new RecordId("person", 1),
                        new RecordId("person", 2),
                    ]);
                }),
            },
            {
                // A-R03: a bracket in a regex literal hid the statements after it from the scan.
                name: "a COMMIT or an early RETURN after a regex literal is refused, and nothing is stored",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("ret", "cmt");
                    const early = yield* Effect.exit(
                        db.transaction([
                            "UPSERT ret:before SET n = 1; LET $r = /[(]/; RETURN 14",
                            "UPSERT ret:after SET n = 2",
                        ]),
                    );
                    expect(failureOf(early)).toBeInstanceOf(SurrealEncodeError);
                    const commit = yield* Effect.exit(
                        db.transaction(["CREATE cmt:1; LET $r = /[(]/; COMMIT", "THROW 'stop'"]),
                    );
                    expect(failureOf(commit)).toBeInstanceOf(SurrealEncodeError);
                    expect(yield* idsOf("ret")).toStrictEqual([]);
                    expect(yield* idsOf("cmt")).toStrictEqual([]);
                }),
            },
            {
                name: "results are by statement, not by query",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("item");
                    const results = yield* db.transaction([
                        "CREATE ONLY item:1; CREATE ONLY item:2",
                        "CREATE ONLY item:3",
                    ]);
                    expect(results).toStrictEqual([
                        { id: new RecordId("item", 1) },
                        { id: new RecordId("item", 2) },
                        { id: new RecordId("item", 3) },
                    ]);
                }),
            },
            {
                name: "a statement sees what the statements before it did",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("counter");
                    const results = yield* db.transaction([
                        "CREATE counter:1 SET n = 1",
                        "UPDATE counter:1 SET n += 1",
                        "SELECT VALUE n FROM counter:1",
                    ]);
                    expect(results[2]).toStrictEqual([2]);
                }),
            },
            {
                name: "no queries do nothing, and answer no results",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    expect(yield* db.transaction([])).toStrictEqual([]);
                }),
            },
            {
                name: "a failure rolls back every query, and is the error that made it fail",
                // Its kind, AlreadyExists, needs a server that gives errors a kind.
                server: structuredErrors,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("person");
                    yield* db.query("CREATE person:1");
                    const exit = yield* Effect.exit(
                        db.transaction(["CREATE person:2", "CREATE person:1", "CREATE person:3"]),
                    );
                    const error = failureOf(exit);
                    expect(error).toBeInstanceOf(SurrealAlreadyExistsError);
                    // The statement is counted in the request, with the BEGIN first.
                    expect(error instanceof SurrealAlreadyExistsError && error.statement).toBe(2);
                    expect(yield* idsOf("person")).toStrictEqual([new RecordId("person", 1)]);
                }),
            },
            {
                name: "a failure of the first statement, and of the last, is the failure",
                server: structuredErrors,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("person");
                    yield* db.query("CREATE person:1");
                    const first = yield* Effect.exit(
                        db.transaction(["CREATE person:1", "CREATE person:2"]),
                    );
                    const last = yield* Effect.exit(
                        db.transaction(["CREATE person:3", "CREATE person:1"]),
                    );
                    expect(failureOf(first)).toBeInstanceOf(SurrealAlreadyExistsError);
                    expect(failureOf(last)).toBeInstanceOf(SurrealAlreadyExistsError);
                    expect(yield* idsOf("person")).toStrictEqual([new RecordId("person", 1)]);
                }),
            },
            {
                // The server reports a broken unique index with the kind `Internal` up to 4.0, and
                // with `AlreadyExists` from 4.1 on; the client reads the kind, never the message
                // (decision 25).
                name: "a broken constraint is the failure, of the kind the server gives, and what was there stays",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query(
                        "DEFINE TABLE user SCHEMALESS; DEFINE INDEX email ON user FIELDS email UNIQUE",
                    );
                    yield* db.query("CREATE user:1 SET email = 'a@example.com'");
                    const exit = yield* Effect.exit(
                        db.transaction([
                            "CREATE user:2 SET email = 'b@example.com'",
                            "CREATE user:3 SET email = 'a@example.com'",
                        ]),
                    );
                    expect(Exit.isFailure(exit)).toBe(true);
                    // The embedded engines are of their own version, not the server's.
                    const target = yield* Target;
                    const remote = target.name === "ws" || target.name === "http";
                    expect(failureOf(exit)?._tag).toBe(
                        remote && !serverBefore("4.1.0")
                            ? "SurrealAlreadyExistsError"
                            : "SurrealServerInternalError",
                    );
                    expect(yield* idsOf("user")).toStrictEqual([new RecordId("user", 1)]);
                }),
            },
            {
                // Review finding F01: 2.2.2 refused this batch; without the check its first part
                // was committed by the caller's COMMIT before the THROW failed the rest.
                name: "a batch that holds its own COMMIT is refused, and nothing of it is applied",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("fixture");
                    const exit = yield* Effect.exit(
                        db.transaction(["CREATE fixture:one", "COMMIT", "THROW 'stop'"]),
                    );
                    expect(failureOf(exit)).toBeInstanceOf(SurrealEncodeError);
                    expect(yield* idsOf("fixture")).toStrictEqual([]);
                }),
            },
            {
                name: "the connection answers the next call after a failed batch",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* Effect.exit(db.transaction(["THROW 'no'"]));
                    expect(yield* db.query("RETURN 1")).toStrictEqual([1]);
                }),
            },
            {
                name: "the words BEGIN, COMMIT, CANCEL and RETURN inside a string are only text",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("note");
                    const [created] = yield* db.transaction([
                        "CREATE ONLY note SET text = 'BEGIN; COMMIT; CANCEL; RETURN 1;'",
                    ]);
                    expect(created).toMatchObject({ text: "BEGIN; COMMIT; CANCEL; RETURN 1;" });
                }),
            },
            {
                /**
                 * 2.2.2 refused this before anything was sent, by reading the text
                 * (`sdk/src/internal/compose-queries.ts`). 3.0 does not read SurrealQL (decision
                 * 11), so the batch is sent as it is, and the server decides: before 3.4 a
                 * `RETURN` ends the transaction where it stands, and commits what ran, so the
                 * statements after it never run and nothing says so; from 3.4 it is a value,
                 * and they run. This test says only that the answer agrees with what ran.
                 */
                name: "a RETURN before the end is refused as 2.2.2 refused it, and nothing of the batch is applied",
                server: returnIsLast,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("person");
                    const exit = yield* Effect.exit(
                        db.transaction(["CREATE person:a", "RETURN 1", "CREATE person:b"]),
                    );
                    expect(failureOf(exit)).toMatchObject({
                        _tag: "SurrealEncodeError",
                        path: "queries[1]",
                        cause: { reason: "return-before-end", index: 1 },
                    });
                    expect(yield* idsOf("person")).toStrictEqual([]);
                }),
            },
            {
                name: "a RETURN last is a value, as a 3.x server gives it",
                server: returnIsLast,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("person");
                    const results = yield* db.transaction(["CREATE person:1", "RETURN 'done'"]);
                    expect(results[1]).toBe("done");
                    expect(yield* idsOf("person")).toStrictEqual([new RecordId("person", 1)]);
                }),
            },
            {
                name: "two queries that give one binding two values are refused, and nothing runs",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("person");
                    const exit = yield* Effect.exit(
                        db.transaction([
                            new BoundQuery("CREATE person:1 SET n = $n", { n: 1 }),
                            new BoundQuery("CREATE person:2 SET n = $n", { n: 2 }),
                        ]),
                    );
                    expect(failureOf(exit)?._tag).toBe("SurrealEncodeError");
                    expect(yield* idsOf("person")).toStrictEqual([]);
                }),
            },
            {
                name: "a batch interrupted on its way is still atomic: all of it, or none",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("pair");
                    const fiber = yield* Effect.forkChild(
                        db.transaction(["CREATE pair:1", "SLEEP 50ms", "CREATE pair:2"]),
                    );
                    yield* Effect.sleep("10 millis");
                    yield* Fiber.interrupt(fiber);
                    // Whatever the server did with it, it did all or nothing.
                    yield* Effect.sleep("100 millis");
                    const ids = yield* idsOf("pair");
                    expect([0, 2]).toContain(Array.isArray(ids) ? ids.length : -1);
                    // And the connection answers the next call.
                    expect(yield* db.query("RETURN 1")).toStrictEqual([1]);
                }),
            },
        ],
    }),
);

// ---------------------------------------------------------------------------------------------
// withTransaction: from `integration/transactions.test.ts`
// ---------------------------------------------------------------------------------------------

run(
    suite({
        name: "withTransaction, ported",
        needs: ["transactions"],
        tests: [
            {
                name: "a committed transaction's writes are seen after it",
                server: sessions,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("person");
                    yield* db.withTransaction((tx) =>
                        Effect.andThen(
                            tx.create(new RecordId("person", 1), { content: { name: "Ada" } }),
                            tx.create(new RecordId("person", 2), { content: { name: "Grace" } }),
                        ),
                    );
                    expect(yield* idsOf("person")).toStrictEqual([
                        new RecordId("person", 1),
                        new RecordId("person", 2),
                    ]);
                }),
            },
            {
                name: "a cancelled transaction's writes are not",
                server: sessions,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("person");
                    const exit = yield* Effect.exit(
                        db.withTransaction((tx) =>
                            Effect.andThen(
                                tx.create(new RecordId("person", 1)),
                                Effect.fail({ _tag: "Changed my mind" } as const),
                            ),
                        ),
                    );
                    expect(failureOf(exit)).toStrictEqual({ _tag: "Changed my mind" });
                    expect(yield* idsOf("person")).toStrictEqual([]);
                }),
            },
            {
                name: "a batch is apart from an interactive transaction that is open beside it",
                server: sessions,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("person");
                    const exit = yield* Effect.exit(
                        db.withTransaction((tx) =>
                            Effect.gen(function* () {
                                yield* tx.query("CREATE person:1");
                                // The batch is a request of its own, on the session.
                                yield* db.transaction(["CREATE person:2"]);
                                return yield* Effect.fail({ _tag: "Cancel" } as const);
                            }),
                        ),
                    );
                    expect(Exit.isFailure(exit)).toBe(true);
                    expect(yield* idsOf("person")).toStrictEqual([new RecordId("person", 2)]);
                }),
            },
            {
                name: "a failure in the body is the server's own kind of error",
                server: sessions,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("person");
                    yield* db.query("CREATE person:1");
                    const exit = yield* Effect.exit(
                        db.withTransaction((tx) => tx.create(new RecordId("person", 1))),
                    );
                    expect(failureOf(exit)).toBeInstanceOf(SurrealAlreadyExistsError);
                }),
            },
        ],
    }),
);

// ---------------------------------------------------------------------------------------------
// live and liveOf: from `integration/query/live.test.ts` and `abort-live.test.ts`
// ---------------------------------------------------------------------------------------------

/** True when the server no longer holds the live query: a second `KILL` of it is refused. */
const isKilled = (id: LiveQueryId) =>
    Effect.gen(function* () {
        const db = yield* Surreal;
        const exit = yield* Effect.exit(db.query(surql`KILL ${new Uuid(id)}`));
        return Exit.isFailure(exit);
    });

run(
    suite({
        name: "live and liveOf, ported",
        needs: ["live"],
        tests: [
            {
                name: "create, update and delete reach the stream, each with its record and value",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("person");
                    const live = yield* db.live(new Table("person"));
                    const events = yield* Effect.forkChild(
                        Stream.runCollect(Stream.take(live.events, 3)),
                    );
                    yield* db.query("CREATE person:1 SET n = 1");
                    yield* db.query("UPDATE person:1 SET n = 2");
                    yield* db.query("DELETE person:1");
                    const seen = yield* Fiber.join(events);
                    expect(seen).toMatchObject([
                        { action: "CREATE", id: new RecordId("person", 1), value: { n: 1 } },
                        { action: "UPDATE", id: new RecordId("person", 1), value: { n: 2 } },
                        { action: "DELETE", id: new RecordId("person", 1) },
                    ]);
                }),
            },
            {
                name: "its id is the server's: a UUID, to read and watch",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("person");
                    const live = yield* db.live(new Table("person"));
                    const id = yield* live.id.current;
                    expect(new Uuid(id).toString()).toBe(id);
                    const [first] = yield* Stream.runCollect(Stream.take(live.id.changes, 1));
                    expect(first).toBe(id);
                }),
            },
            {
                name: "liveOf reads a query registered by hand, and is killed with its scope",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("person");
                    const [uuid] = yield* db.query("LIVE SELECT * FROM person");
                    if (!(uuid instanceof Uuid)) return yield* Effect.die("the server gave no id");
                    const id = LiveQueryId(uuid.toString());
                    const seen = yield* Effect.scoped(
                        Effect.gen(function* () {
                            const live = yield* db.liveOf(id);
                            const events = yield* Effect.forkChild(
                                Stream.runCollect(Stream.take(live.events, 1)),
                            );
                            yield* db.query("CREATE person:1 SET n = 1");
                            return yield* Fiber.join(events);
                        }),
                    );
                    expect(seen).toMatchObject([{ action: "CREATE", value: { n: 1 } }]);
                    expect(yield* isKilled(id)).toBe(true);
                }),
            },
            {
                name: "leaving the scope kills the query on the server, and ends its stream",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("person");
                    const id = yield* Effect.scoped(
                        Effect.flatMap(db.live(new Table("person")), (live) => live.id.current),
                    );
                    expect(yield* isKilled(id)).toBe(true);
                }),
            },
            {
                name: "many scopes come and go, and leave no query behind; the one that stays keeps its events",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("person");
                    const stays = yield* db.live(new Table("person"));
                    const kept = yield* Effect.forkChild(
                        Stream.runCollect(Stream.take(stays.events, 1)),
                    );
                    const gone: Array<LiveQueryId> = [];
                    for (let request = 0; request < 20; request++) {
                        gone.push(
                            yield* Effect.scoped(
                                Effect.flatMap(
                                    db.live(new Table("person")),
                                    (live) => live.id.current,
                                ),
                            ),
                        );
                    }
                    yield* db.query("CREATE person:1 SET n = 1");
                    expect(yield* Fiber.join(kept)).toMatchObject([{ action: "CREATE" }]);
                    for (const id of gone) expect(yield* isKilled(id)).toBe(true);
                }),
            },
            {
                name: "however an interruption meets registration, the stream ends and the connection carries on",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* tables("person");
                    for (const wait of [0, 1, 2, 5]) {
                        const fiber = yield* Effect.forkChild(
                            Effect.scoped(
                                Effect.andThen(db.live(new Table("person")), Effect.never),
                            ),
                        );
                        yield* Effect.sleep(`${wait} millis`);
                        yield* Fiber.interrupt(fiber);
                    }
                    expect(yield* db.query("RETURN 1")).toStrictEqual([1]);
                }),
            },
        ],
    }),
);

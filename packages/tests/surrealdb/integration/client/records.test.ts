/**
 * The 2.x integration tests of the record operations, ported to 3.0 (`packages/tests/surrealdb/
 * integration/query/{select,create,delete,insert,update,upsert,relate,run,params}.test.ts` and
 * `integration/escape.test.ts`), over WebSocket and HTTP against a real server.
 *
 * Each 2.x case is here in its 3.0 form, but for these, which a type or a unit test now covers:
 * - every `compile` case: nothing is built ahead of the call; the SurrealQL of each operation is
 *   `unit/client/operations.test.ts`, "the clauses of each operation";
 * - `delete`'s "version() is not supported": `DELETE` has no `version`, so it does not compile
 *   (`typecheck/client/clauses.ts`);
 * - `relate`'s "multiple": 3.0's `relate` makes one edge; several are a `query` of `RELATE`.
 * - `escape`'s table names written into text: the client never writes a name into SurrealQL, it
 *   binds the table, so the round trip of record ids below is what is left to show.
 *
 * Needs the `surreal` binary. Run from `packages/tests/surrealdb`:
 * `bun test ./integration/client/records.test.ts`, or `bun run v3:integration` from the root.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import {
    Auth,
    BoundIncluded,
    type CallFailure,
    type Capability,
    Database,
    deliveryOf,
    Namespace,
    RecordId,
    RecordIdRange,
    type StartupFailure,
    StringRecordId,
    Surreal,
    Table,
} from "../../../../sdk/src/index.ts";
import { startHookLimit } from "../limits.ts";
import { serverBefore } from "../server-version.ts";
import { type Server, start } from "./server.ts";

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

const root = { username: "root", password: Redacted.make("root") } as const;
const namespace = Namespace("records");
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
        `DEFINE NAMESPACE IF NOT EXISTS records; USE NS records; DEFINE DATABASE IF NOT EXISTS ${String(name)}`,
    );
});

const person = new Table("person");
const john = new RecordId("person", 1);
const mary = new RecordId("person", 2);
const johnRecord = { id: john, firstname: "John", lastname: "Doe" };
const maryRecord = { id: mary, firstname: "Mary", lastname: "Doe" };

/** 2.x's `insertMockRecords`: two people. */
const mock = Effect.gen(function* () {
    yield* (yield* Surreal).insert(person, { content: [johnRecord, maryRecord] });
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

describe.each(["ws", "http"] as const)("select (2.x select.test.ts), over %s", (transport) => {
    test("one record by its id, by the text of its id, a table and a range", async () => {
        const got = value(
            await run(transport, (db) =>
                Effect.gen(function* () {
                    yield* mock;
                    return {
                        single: yield* db.select(john),
                        text: yield* db.select(new StringRecordId("person:1")),
                        table: yield* db.select(person),
                        range: yield* db.select(
                            new RecordIdRange(person, new BoundIncluded(1), new BoundIncluded(2)),
                        ),
                    };
                }),
            ),
        );
        expect(got.single).toStrictEqual(johnRecord);
        expect(got.text).toStrictEqual(johnRecord);
        expect(got.table).toStrictEqual([johnRecord, maryRecord]);
        expect(got.range).toStrictEqual([johnRecord, maryRecord]);
    });
});

describe.each(["ws", "http"] as const)("create (2.x create.test.ts), over %s", (transport) => {
    test("one record by its id, by the text of its id, and a record of a table", async () => {
        const got = value(
            await run(transport, (db) =>
                Effect.gen(function* () {
                    const single = yield* db.create(john, {
                        content: { firstname: "John", lastname: "Doe" },
                    });
                    const text = yield* db.create(new StringRecordId("person:2"), {
                        content: { firstname: "Mary", lastname: "Doe" },
                    });
                    const made = yield* db.create(person, { content: { firstname: "Ann" } });
                    return { single, text, made };
                }),
            ),
        );
        expect(got.single).toStrictEqual(johnRecord);
        expect(got.text).toStrictEqual(maryRecord);
        // A record of a table is made with an id of the server's choosing.
        expect(got.made).toEqual([expect.objectContaining({ firstname: "Ann" })]);
    });
});

describe.each(["ws", "http"] as const)("delete (2.x delete.test.ts), over %s", (transport) => {
    test("one record by its id, by the text of its id, and a whole table", async () => {
        const got = value(
            await run(transport, (db) =>
                Effect.gen(function* () {
                    yield* mock;
                    const single = yield* db.delete(john);
                    const text = yield* db.delete(new StringRecordId("person:2"));
                    yield* mock;
                    const all = yield* db.delete(person);
                    const left = yield* db.select(person);
                    return { single, text, all, left };
                }),
            ),
        );
        expect(got.single).toStrictEqual(johnRecord);
        expect(got.text).toStrictEqual(maryRecord);
        expect(got.all).toStrictEqual([johnRecord, maryRecord]);
        expect(got.left).toStrictEqual([]);
    });
});

describe.each(["ws", "http"] as const)("insert (2.x insert.test.ts), over %s", (transport) => {
    test("one record and several", async () => {
        const got = value(
            await run(transport, (db) =>
                Effect.gen(function* () {
                    const single = yield* db.insert(person, { content: johnRecord });
                    const several = yield* db.insert(new Table("other"), {
                        content: [
                            { id: new RecordId("other", 1), n: 1 },
                            { id: new RecordId("other", 2), n: 2 },
                        ],
                    });
                    return { single, several };
                }),
            ),
        );
        expect(got.single).toStrictEqual([johnRecord]);
        expect(got.several).toStrictEqual([
            { id: new RecordId("other", 1), n: 1 },
            { id: new RecordId("other", 2), n: 2 },
        ]);
    });
});

describe.each(["ws", "http"] as const)(
    "update and upsert (2.x update.test.ts, upsert.test.ts), over %s",
    (transport) => {
        test("content, merge and replace, by the id and by the text of the id", async () => {
            const got = value(
                await run(transport, (db) =>
                    Effect.gen(function* () {
                        yield* mock;
                        const content = yield* db.update(john, {
                            content: { firstname: "Johnny" },
                        });
                        const merged = yield* db.update(new StringRecordId("person:2"), {
                            merge: { age: 30 },
                        });
                        const replaced = yield* db.update(mary, { replace: { firstname: "M" } });
                        // An upsert makes the record that is not there.
                        const upserted = yield* db.upsert(new RecordId("person", 3), {
                            content: { firstname: "Ann" },
                        });
                        const upMerged = yield* db.upsert(new RecordId("person", 3), {
                            merge: { lastname: "Lee" },
                        });
                        return { content, merged, replaced, upserted, upMerged };
                    }),
                ),
            );
            expect(got.content).toStrictEqual({ id: john, firstname: "Johnny" });
            expect(got.merged).toStrictEqual({ ...maryRecord, age: 30 });
            expect(got.replaced).toStrictEqual({ id: mary, firstname: "M" });
            expect(got.upserted).toStrictEqual({ id: new RecordId("person", 3), firstname: "Ann" });
            expect(got.upMerged).toStrictEqual({
                id: new RecordId("person", 3),
                firstname: "Ann",
                lastname: "Lee",
            });
        });
    },
);

describe.each(["ws", "http"] as const)("relate (2.x relate.test.ts), over %s", (transport) => {
    test("an edge by its id, and an edge of a table, with its content", async () => {
        const from = new RecordId("edge", "in");
        const to = new RecordId("edge", "out");
        const got = value(
            await run(transport, (db) =>
                Effect.gen(function* () {
                    const byId = yield* db.relate(from, new RecordId("graph", 1), to, {
                        content: { num: 123 },
                    });
                    const byTable = yield* db.relate(from, new Table("graph"), to, {
                        content: { num: 456 },
                    });
                    return { byId, byTable };
                }),
            ),
        );
        expect(got.byId).toMatchObject({
            id: new RecordId("graph", 1),
            in: from,
            out: to,
            num: 123,
        });
        expect(got.byTable).toMatchObject({ in: from, out: to, num: 456 });
        expect(got.byTable).toHaveProperty("id.table.name", "graph");
    });
});

describe.each(["ws", "http"] as const)(
    "run and params (2.x run.test.ts, params.test.ts), over %s",
    (transport) => {
        test("a function runs with its arguments", async () => {
            const got = value(await run(transport, (db) => db.run("string::len", ["hello"])));
            expect(got).toBe(5);
        });

        test("versioned run reports a missing model or the server feature boundary", async () => {
            const error = value(
                await run(transport, (db) =>
                    Effect.flip(db.run("ml::missing", [1], { functionVersion: "1.0.0" })),
                ),
            );
            if (serverBefore("4.0.0")) {
                expect(deliveryOf(error)).toBe("answered");
            } else {
                expect(error).toMatchObject({
                    _tag: "SurrealUnsupportedFeatureError",
                    feature: "surreal-ml",
                });
                expect(deliveryOf(error)).toBe("never-sent");
            }
        });

        test("a variable is defined, kept, read back and unset", async () => {
            const got = value(
                await run(transport, (db) =>
                    Effect.gen(function* () {
                        yield* db.set("test", 123);
                        const defined = yield* db.query("RETURN $test");
                        const kept = yield* db.variables;
                        yield* db.unset("test");
                        const unset = yield* db.query("RETURN $test");
                        return { defined, kept, unset, after: yield* db.variables };
                    }),
                ),
            );
            expect(got.defined).toEqual([123]);
            expect(got.kept).toEqual({ test: 123 });
            expect(got.unset).toEqual([undefined]);
            expect(got.after).toEqual({});
        });
    },
);

describe.each(["ws", "http"] as const)(
    "names that need escaping (2.x escape.test.ts), over %s",
    (transport) => {
        const names = [
            "hello-world",
            "back\\slash",
            "trailing\\",
            "with⟩angle",
            "\\⟩",
            "tick`",
            "tick`and⟩angle",
            "⟨both⟩",
            "ünïcödé",
        ];

        test("record ids of every table name reach the server and come back unchanged", async () => {
            const got = value(
                await run(transport, (db) =>
                    Effect.forEach(names, (name) =>
                        Effect.gen(function* () {
                            const id = new RecordId(name, name);
                            yield* db.create(id, { content: { name } });
                            return yield* db.select(id);
                        }),
                    ),
                ),
            );
            expect(got).toEqual(names.map((name) => ({ id: new RecordId(name, name), name })));
        });
    },
);

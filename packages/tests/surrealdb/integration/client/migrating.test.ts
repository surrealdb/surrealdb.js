/** The migration guide's builder replacements on the same installed connection.
 * Frozen options combine the former Promise gaps with actual server readback. */
import { beforeAll, expect, test } from "bun:test";
import {
    Database,
    Duration,
    Namespace,
    RecordId,
    StringRecordId,
    Surreal,
    surql,
    Table,
} from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { type PromiseSession, SurrealClient } from "../../../../sdk/src/promise/index.ts";
import { type Server, server as start, stopAfterFile } from "../harness-host.ts";
import { startHookLimit } from "../limits.ts";

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
stopAfterFile();

const person = new Table("person");
const from = new RecordId("person", "a");
const to = new RecordId("person", "b");
const text = new StringRecordId("person:a");
const Person = Schema.Struct({ name: Schema.String, age: Schema.Number });
const Select = Schema.Array(Schema.Struct({ name: Schema.String }));
const first = { name: "Ada", age: 20 };
const second = { name: "Max", age: 10 };
const read = Object.freeze({
    fields: ["name"] as const,
    where: surql`age >= ${18}`,
    start: 0,
    limit: 1,
    serverTimeout: new Duration("5s"),
    decoder: Select,
});
const create = Object.freeze({ content: first, output: "after" as const, decoder: Person });
const insertClauses = Object.freeze({
    ignore: true,
    relation: false,
    decoder: Schema.Array(Person),
});
const inserted = [{ ...second, id: to }];
const insert = Object.freeze({ content: inserted, ...insertClauses });
const update = Object.freeze({
    where: surql`age = ${20}`,
    merge: { age: 21 },
    decoder: Schema.Array(Person),
});
const replace = Object.freeze({ replace: first, decoder: Person });
const edge = new Table("knows");
const relateClauses = Object.freeze({
    decoder: Schema.Array(Schema.Struct({ since: Schema.Number })),
});
const related = { since: 2001 };
const relate = Object.freeze({ content: related, ...relateClauses });
const remove = Object.freeze({ output: "before" as const, decoder: Person });
const expected = [
    first,
    [second],
    [{ name: "Ada" }],
    [{ ...first, age: 21 }],
    first,
    [{ since: 2001 }],
    first,
];

const core = Effect.gen(function* () {
    const db = yield* Surreal;
    return [
        yield* db.create(text, create),
        yield* db.insert(person, insert),
        yield* db.select(person, read),
        yield* db.update(person, update),
        yield* db.upsert(text, replace),
        yield* db.relate([from], edge, [to], relate),
        yield* db.delete(text, remove),
    ];
});

const exercise = async <S>(db: PromiseSession<S>, transport: "ws" | "http") => {
    await db.query(
        `DEFINE NAMESPACE IF NOT EXISTS migration; USE NS migration; DEFINE DATABASE IF NOT EXISTS ${transport}; USE DB ${transport}; DEFINE TABLE person SCHEMALESS; DEFINE TABLE knows SCHEMALESS;`,
    );
    expect(await db.runEffect(core)).toEqual(expected);
    expect(await db.select(to, { decoder: Person })).toEqual(second);
    await db.query("DELETE knows; DELETE person;");
    const signal = new AbortController().signal;
    const clauses = Object.freeze({ ...read, signal, timeout: 5000 });
    expect([
        await db.create(text, create),
        await db.insert(person, inserted, insertClauses),
        await db.select(person, clauses),
        await db.update(person, update),
        await db.upsert(text, replace),
        await db.relate([from], edge, [to], related, relateClauses),
        await db.delete(text, remove),
    ]).toEqual(expected);
    expect(
        await db.runEffect(Effect.flatMap(Surreal, (s) => s.select(to, { decoder: Person }))),
    ).toEqual(second);
};
for (const transport of ["ws", "http"] as const) {
    test(`MIGRATING: frozen record clauses, list RELATE and text ids agree over ${transport}`, async () => {
        const options = Object.freeze({
            namespace: Namespace("migration"),
            database: Database(transport),
            auth: () => ({ username: "root", password: Redacted.make("root") }),
            transport: Object.freeze({ checkVersion: true }),
        });
        if (transport === "ws") {
            await using db = await SurrealClient.connect(server.ws, options);
            await exercise(db, transport);
        } else {
            await using db = await SurrealClient.connect(server.http, options);
            await exercise(db, transport);
        }
    });
}

/**
 * Ported from 2.x `integration/query/timeout.test.ts`: every record operation with a server
 * timeout (`serverTimeout`, 2.x's `.timeout()`) runs against a server, so a clause that compiles
 * and that the server refuses, or ignores, is caught. Each of the seven finishes within a
 * generous limit; each fails as a timed-out query past a tight one, made slow by an event on its
 * table, or for `select` by a condition that sleeps; and `VERSION` before `TIMEOUT` is parsed for
 * `select`, `create` and `insert`.
 */
import { expect } from "bun:test";
import {
    DateTime,
    Duration,
    RecordId,
    Surreal,
    type SurrealError,
    surql,
    Table,
} from "@surrealdb/effect";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { run, suite } from "../../harness.ts";
import { structuredErrors } from "../../server-version.ts";

/** Plenty of time for any of the statements below. */
const generous = new Duration("30s");
/** Much shorter than the two seconds the slow statements sleep. */
const tight = new Duration("200ms");

const person = new Table("person");
const one = new RecordId("person", 1);

const seed = Effect.gen(function* () {
    const db = yield* Surreal;
    yield* db.query("CREATE person:1 SET firstname = 'John', lastname = 'Doe'");
    yield* db.query("CREATE person:2 SET firstname = 'Mary', lastname = 'Doe'");
});

/** Makes every write to `table` take two seconds. */
const slow = (table: string) =>
    Effect.gen(function* () {
        const db = yield* Surreal;
        yield* db.query(`DEFINE EVENT slow ON TABLE ${table} WHEN true THEN { sleep(2s) }`);
    });

interface Case {
    readonly name: string;
    readonly seeded: boolean;
    /** The table whose event makes the statement slow; `select` is slow by its condition. */
    readonly slowTable?: string;
    readonly run: (
        db: Surreal["Service"],
        timeout: Duration,
        slow: boolean,
    ) => Effect.Effect<unknown, SurrealError>;
    readonly expect: (answer: unknown) => void;
}

const cases: ReadonlyArray<Case> = [
    {
        name: "select",
        seeded: true,
        run: (db, timeout, slowly) =>
            db.select(
                person,
                slowly
                    ? { where: surql`sleep(2s) IS NONE`, serverTimeout: timeout }
                    : { serverTimeout: timeout },
            ),
        expect: (answer) => expect(answer).toHaveLength(2),
    },
    {
        name: "create",
        seeded: false,
        slowTable: "person",
        run: (db, timeout) =>
            db.create(one, {
                content: { firstname: "John", lastname: "Doe" },
                serverTimeout: timeout,
            }),
        expect: (answer) =>
            expect(answer).toStrictEqual({ id: one, firstname: "John", lastname: "Doe" }),
    },
    {
        name: "insert",
        seeded: false,
        slowTable: "person",
        run: (db, timeout) =>
            db.insert(person, {
                content: { id: one, firstname: "John", lastname: "Doe" },
                serverTimeout: timeout,
            }),
        expect: (answer) =>
            expect(answer).toStrictEqual([{ id: one, firstname: "John", lastname: "Doe" }]),
    },
    {
        name: "update",
        seeded: true,
        slowTable: "person",
        run: (db, timeout) =>
            db.update(one, { merge: { firstname: "Bob" }, serverTimeout: timeout }),
        expect: (answer) =>
            expect(answer).toStrictEqual({ id: one, firstname: "Bob", lastname: "Doe" }),
    },
    {
        name: "upsert",
        seeded: true,
        slowTable: "person",
        run: (db, timeout) =>
            db.upsert(one, { merge: { firstname: "Bob" }, serverTimeout: timeout }),
        expect: (answer) =>
            expect(answer).toStrictEqual({ id: one, firstname: "Bob", lastname: "Doe" }),
    },
    {
        name: "delete",
        seeded: true,
        slowTable: "person",
        run: (db, timeout) => db.delete(one, { serverTimeout: timeout }),
        expect: (answer) =>
            expect(answer).toStrictEqual({ id: one, firstname: "John", lastname: "Doe" }),
    },
    {
        name: "relate",
        seeded: false,
        slowTable: "graph",
        run: (db, timeout) =>
            db.relate(new RecordId("edge", "in"), new Table("graph"), new RecordId("edge", "out"), {
                content: { num: 123 },
                serverTimeout: timeout,
            }),
        expect: (answer) =>
            expect(answer).toMatchObject({
                in: new RecordId("edge", "in"),
                out: new RecordId("edge", "out"),
                num: 123,
            }),
    },
];

/** The error a call failed with, or a defect naming its success. */
const failureOf = (exit: Exit.Exit<unknown, SurrealError>) => {
    if (Exit.isSuccess(exit)) throw new Error("expected the call to fail");
    const found = Cause.findErrorOption(exit.cause);
    if (found._tag === "None") throw new Error(Cause.pretty(exit.cause));
    return found.value;
};

run(
    suite({
        name: "serverTimeout",
        tests: [
            ...cases.map((each) => ({
                name: `${each.name}: completes within a generous timeout`,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    if (each.seeded) yield* seed;
                    each.expect(yield* each.run(db, generous, false));
                }),
            })),
            ...cases.map((each) => ({
                name: `${each.name}: fails as a timed-out query past a tight timeout`,
                server: structuredErrors,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    if (each.seeded) yield* seed;
                    if (each.slowTable !== undefined) yield* slow(each.slowTable);
                    const exit = yield* Effect.exit(each.run(db, tight, true));
                    expect(failureOf(exit)).toMatchObject({
                        _tag: "SurrealQueryError",
                        details: { kind: "TimedOut" },
                    });
                }),
            })),
            {
                name: "VERSION before TIMEOUT is parsed for select, create and insert",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const version = new DateTime(0);
                    const exits = [
                        yield* Effect.exit(db.select(person, { version, serverTimeout: generous })),
                        yield* Effect.exit(
                            db.create(new RecordId("person", 3), {
                                content: {},
                                version,
                                serverTimeout: generous,
                            }),
                        ),
                        yield* Effect.exit(
                            db.insert(person, {
                                content: { id: new RecordId("person", 4) },
                                version,
                                serverTimeout: generous,
                            }),
                        ),
                    ];
                    // A store that keeps no versions may refuse VERSION as a server error; never
                    // as text it could not parse.
                    for (const exit of exits) {
                        if (Exit.isSuccess(exit)) continue;
                        const found = Cause.findErrorOption(exit.cause);
                        expect(found._tag === "Some" ? found.value._tag : "none").not.toBe(
                            "SurrealValidationError",
                        );
                    }
                }),
            },
        ],
    }),
);

/**
 * Ported from 2.x `integration/transactions.test.ts`. The two shapes of decision 12:
 * `transaction([...])`, a batch sent as one request inside `BEGIN` and `COMMIT`, on every target;
 * and `withTransaction(body)`, interactive, over every target with `Capability.Transactions`,
 * which commits when the body succeeds and cancels when it fails. 2.x's `beginTransaction`,
 * `commit` and `cancel` are the body's success and failure.
 *
 * As 2.x did, a batch that holds its own `BEGIN`, `COMMIT` or `CANCEL` is refused before it is
 * sent (decision 11, as ruled), and so is a `RETURN` followed by another statement (ruling 13).
 */
import { expect } from "bun:test";
import { BoundQuery, RecordId, Surreal, type SurrealError, Table } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { run, suite } from "../harness.ts";
import { returnIsLast, sessions, structuredErrors } from "../server-version.ts";

const person = new Table("person");
const john = new RecordId("person", "john");
const mary = new RecordId("person", "mary");

const failureOf = <A, R>(effect: Effect.Effect<A, SurrealError, R>) =>
    Effect.gen(function* () {
        const error = Exit.findErrorOption(yield* Effect.exit(effect));
        if (error._tag === "None") return yield* Effect.die("expected a failure");
        return error.value;
    });

const namesOf = (people: unknown): ReadonlyArray<unknown> =>
    Array.isArray(people)
        ? people.map((each) =>
              typeof each === "object" && each !== null && "name" in each ? each.name : undefined,
          )
        : [];

const setup = Effect.gen(function* () {
    const db = yield* Surreal;
    yield* db.query("DEFINE TABLE person SCHEMALESS");
});

run(
    suite({
        name: "withTransaction()",
        needs: ["transactions"],
        tests: [
            {
                name: "committed transaction",
                server: sessions,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    yield* db.withTransaction((tx) =>
                        Effect.gen(function* () {
                            const created = yield* tx.create(john, {
                                content: { name: "John Doe" },
                            });
                            expect(created).toStrictEqual({ id: john, name: "John Doe" });
                            // Not seen outside the transaction until it commits.
                            expect(yield* db.select(john)).toBeUndefined();
                        }),
                    );
                    expect(yield* db.select(john)).toStrictEqual({ id: john, name: "John Doe" });
                }),
            },
            {
                name: "cancelled transaction",
                server: sessions,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    const exit = yield* Effect.exit(
                        db.withTransaction((tx) =>
                            Effect.andThen(
                                tx.create(john, { content: { name: "John Doe" } }),
                                Effect.fail("cancel it"),
                            ),
                        ),
                    );
                    const error = Exit.findErrorOption(exit);
                    expect(error._tag === "Some" && error.value).toBe("cancel it");
                    expect(yield* db.select(john)).toBeUndefined();
                }),
            },
            {
                name: "a transaction() is separate from, and not part of, an interactive transaction",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    yield* Effect.exit(
                        db.withTransaction((tx) =>
                            Effect.gen(function* () {
                                yield* tx.create(new RecordId("person", "inner"), {
                                    content: { name: "Inner" },
                                });
                                yield* db.transaction(["CREATE person:outer SET name = 'Outer'"]);
                                // The batch committed on its own; the interactive one has not.
                                expect(
                                    yield* db.select(new RecordId("person", "outer")),
                                ).toMatchObject({
                                    name: "Outer",
                                });
                                expect(
                                    yield* db.select(new RecordId("person", "inner")),
                                ).toBeUndefined();
                                return yield* Effect.fail("cancel it");
                            }),
                        ),
                    );
                    expect(yield* db.select(new RecordId("person", "inner"))).toBeUndefined();
                }),
            },
        ],
    }),
);

run(
    suite({
        name: "transaction()",
        tests: [
            {
                name: "commits every query, and returns the result of each statement",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    const results = yield* db.transaction([
                        `CREATE ONLY person:john SET name = 'John'`,
                        new BoundQuery("CREATE ONLY $mary SET name = $name", {
                            mary,
                            name: "Mary",
                        }),
                        "SELECT * FROM person",
                    ]);
                    // One result per statement, and none for the BEGIN and COMMIT around them.
                    expect(results).toHaveLength(3);
                    expect(results[0]).toMatchObject({ name: "John" });
                    expect(results[1]).toMatchObject({ name: "Mary" });
                    expect([...namesOf(results[2])].sort()).toEqual(["John", "Mary"]);
                    expect(yield* db.select(john)).toMatchObject({ name: "John" });
                    expect(yield* db.select(mary)).toMatchObject({ name: "Mary" });
                }),
            },
            {
                name: "results are positional per statement, not per input",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    expect(yield* db.transaction(["1; 2", "3"])).toStrictEqual([1, 2, 3]);
                }),
            },
            {
                name: "statements can see what the statements before them did",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const [, , total] = yield* db.transaction([
                        "CREATE counter:a SET n = 1",
                        "CREATE counter:b SET n = 2",
                        "math::sum((SELECT VALUE n FROM counter))",
                    ]);
                    expect(total).toBe(3);
                }),
            },
            {
                name: "an empty list does nothing",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    expect(yield* db.transaction([])).toStrictEqual([]);
                }),
            },
            {
                name: "uses the session it was called on",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.set("who", "default");
                    expect(yield* db.transaction(["$who"])).toStrictEqual(["default"]);
                }),
            },
            {
                name: "rolls back every query, and fails with the error which made it fail",
                server: structuredErrors,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    const error = yield* failureOf(
                        db.transaction([
                            "CREATE person:before SET name = 'Before'",
                            "THROW 'boom'",
                            "CREATE person:after SET name = 'After'",
                        ]),
                    );
                    // The cause, not a statement it cancelled.
                    expect(error._tag).toBe("SurrealThrownError");
                    expect(error).toMatchObject({ message: "An error occurred: boom" });
                    expect(yield* db.select(person)).toStrictEqual([]);
                }),
            },
            {
                name: "fails with the failure when it is the first or the last statement",
                server: structuredErrors,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const first = yield* failureOf(
                        db.transaction([
                            "THROW 'boom'",
                            "CREATE person:after",
                            "CREATE person:more",
                        ]),
                    );
                    const last = yield* failureOf(
                        db.transaction([
                            "CREATE person:before",
                            "CREATE person:more",
                            "THROW 'boom'",
                        ]),
                    );
                    expect([first._tag, last._tag]).toStrictEqual([
                        "SurrealThrownError",
                        "SurrealThrownError",
                    ]);
                }),
            },
            {
                name: "fails with the failure of a constraint, and keeps everything which was there",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query(`
                        DEFINE TABLE person SCHEMALESS;
                        DEFINE INDEX unique_name ON person FIELDS name UNIQUE;
                        CREATE person:john SET name = 'John';
                    `);
                    const error = yield* failureOf(
                        db.transaction([
                            "CREATE person:mary SET name = 'Mary'",
                            "CREATE person:duplicate SET name = 'John'",
                            "CREATE person:jane SET name = 'Jane'",
                        ]),
                    );
                    expect(error).toMatchObject({
                        message: expect.stringContaining("already contains"),
                    });
                    expect(namesOf(yield* db.select(person))).toStrictEqual(["John"]);
                }),
            },
            {
                name: "an error in the request is the specific kind it is",
                server: structuredErrors,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const error = yield* failureOf(db.transaction(["1", "SEL ECT oops"]));
                    expect(error._tag).toBe("SurrealValidationError");
                }),
            },
            {
                name: "the connection is usable afterwards",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* failureOf(db.transaction(["THROW 'boom'"]));
                    expect(yield* db.transaction(["1"])).toStrictEqual([1]);
                    expect(yield* db.query("RETURN 2")).toStrictEqual([2]);
                }),
            },
            {
                name: "the keywords in strings are fine",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const [created] = yield* db.transaction([
                        "CREATE ONLY note SET text = 'BEGIN; COMMIT; CANCEL; RETURN 1;'",
                    ]);
                    expect(created).toMatchObject({ text: "BEGIN; COMMIT; CANCEL; RETURN 1;" });
                }),
            },
            {
                name: "a RETURN last is fine",
                server: returnIsLast,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const results = yield* db.transaction(["CREATE person:a", "RETURN 7"]);
                    expect(results).toHaveLength(2);
                    expect(results[1]).toBe(7);
                }),
            },
            {
                name: "two queries binding the same parameter are refused",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const exit = yield* Effect.exit(
                        db.transaction([
                            new BoundQuery("$id", { id: 1 }),
                            new BoundQuery("$id", { id: 2 }),
                        ]),
                    );
                    expect(Exit.isFailure(exit)).toBe(true);
                }),
            },
            {
                name: "a RETURN which would end the transaction early is refused, and nothing is applied",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    const exit = yield* Effect.exit(
                        db.transaction(["CREATE person:a", "RETURN 1", "CREATE person:b"]),
                    );
                    expect(Exit.isFailure(exit)).toBe(true);
                    expect(yield* db.select(person)).toStrictEqual([]);
                }),
            },
        ],
    }),
);

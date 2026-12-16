/**
 * Run-time tests of `transaction([...])` (decisions 12 and 37). Its type, its exact error union
 * and that `query` takes no `retryConflicts` are proved in `typecheck/client/transaction.ts` and
 * `packages/tests/surrealdb/typecheck/target/api-negative.ts`. These tests cover what a type cannot: what is sent, how the answer is
 * read, which failure is the cause, and that a conflict is repeated only when asked and only
 * because the batch is one transaction.
 */
import { describe, expect, test } from "bun:test";
import { Effect, Exit, Schedule } from "effect";
import { BoundQuery, surql } from "../../../../sdk/src/BoundQuery.ts";
import {
    SurrealAlreadyExistsError,
    SurrealEncodeError,
    SurrealProtocolError,
    SurrealQueryError,
} from "../../../../sdk/src/errors.ts";
import { transactionOn } from "../../../../sdk/src/Transaction.ts";
import { failed, failureOf, ok, scriptedTransport, sealedSession } from "./tx-live-fakes.ts";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.exit(effect));

describe("decision 12: transaction([...]) sends several queries as one request", () => {
    test("nothing to do sends nothing, and answers no results", async () => {
        const transport = scriptedTransport(() => Effect.die("nothing is sent"));
        const exit = await run(
            transactionOn({ transport: transport.shape, session: undefined, admit: Effect.void })(
                [],
            ),
        );
        expect(exit).toStrictEqual(Exit.succeed([]));
        expect(transport.calls).toHaveLength(0);
    });

    test("one query call, inside BEGIN and COMMIT, with every binding and the session", async () => {
        const transport = scriptedTransport(() =>
            Effect.succeed([ok(null), ok([{ n: 1 }]), ok([{ n: 2 }]), ok(null)]),
        );
        const session = sealedSession("s-1");
        const batch = transactionOn({ transport: transport.shape, session, admit: Effect.void });
        const exit = await run(
            batch([
                surql`CREATE person SET n = ${1}`,
                new BoundQuery("CREATE person SET n = $n -- a comment", { n: 2 }),
            ]),
        );
        expect(exit).toStrictEqual(Exit.succeed([[{ n: 1 }], [{ n: 2 }]]));
        expect(transport.calls).toHaveLength(1);
        const [call] = transport.calls;
        expect(call?.method).toBe("query");
        expect(call?.session).toBe(session);
        expect(call?.transaction).toBeUndefined();
        // A line comment at the end of a query cannot swallow the `;` after it.
        expect(call?.params).toStrictEqual([
            "BEGIN;\nCREATE person SET n = $bind__0\n;\nCREATE person SET n = $n -- a comment\n;\nCOMMIT;",
            { n: 2, bind__0: 1 },
        ]);
    });

    test("the default session is not named, so the transport uses its own", async () => {
        const transport = scriptedTransport(() => Effect.succeed([ok(null), ok(1), ok(null)]));
        await run(
            transactionOn({ transport: transport.shape, session: undefined, admit: Effect.void })([
                "RETURN 1",
            ]),
        );
        expect(transport.calls[0] !== undefined && "session" in transport.calls[0]).toBe(false);
    });

    test("before 3.0 the server reports no BEGIN and COMMIT, so no result is left out", async () => {
        const transport = scriptedTransport(() => Effect.succeed([ok(1), ok(2)]), []);
        const batch = transactionOn({
            transport: transport.shape,
            session: undefined,
            admit: Effect.void,
        });
        // Bare expressions: before 3.0 a RETURN is refused (ruling 13).
        expect(await run(batch(["1", "2"]))).toStrictEqual(Exit.succeed([1, 2]));
    });

    test("an answer without the BEGIN and the COMMIT of 3.0 is not one the batch can have", async () => {
        const transport = scriptedTransport(() => Effect.succeed([ok(1)]));
        const exit = await run(
            transactionOn({ transport: transport.shape, session: undefined, admit: Effect.void })([
                "RETURN 1",
            ]),
        );
        expect(Exit.isFailure(exit) && exit.cause.toString()).toContain("SurrealProtocolError");
    });

    test("an answer that is not a list of statements fails as unexpected, after it was sent", async () => {
        const transport = scriptedTransport(() => Effect.succeed({ status: "OK" }));
        const exit = await run(
            Effect.flip(
                transactionOn({
                    transport: transport.shape,
                    session: undefined,
                    admit: Effect.void,
                })(["RETURN 1"]),
            ),
        );
        expect(exit).toStrictEqual(
            Exit.succeed(
                new SurrealProtocolError({ reason: "unexpected-answer", cause: { status: "OK" } }),
            ),
        );
    });

    test("two queries that give one binding two values are refused, and nothing is sent", async () => {
        const transport = scriptedTransport(() => Effect.die("nothing is sent"));
        const batch = transactionOn({
            transport: transport.shape,
            session: undefined,
            admit: Effect.void,
        });
        const exit = await run(
            Effect.flip(
                batch([
                    new BoundQuery("RETURN $a", { a: 1 }),
                    new BoundQuery("RETURN $a", { a: 2 }),
                ]),
            ),
        );
        expect(Exit.isSuccess(exit) && exit.value).toBeInstanceOf(SurrealEncodeError);
        expect(transport.calls).toHaveLength(0);
    });
});

describe("a failed batch fails with its cause, not with what the cause did to the others", () => {
    test("the statements the failure cancelled and the COMMIT it aborted are passed over", async () => {
        const transport = scriptedTransport(() =>
            Effect.succeed([
                ok(null),
                failed(
                    "Query",
                    "NotExecuted",
                    "The query was not executed due to a failed transaction",
                ),
                failed("AlreadyExists", undefined, "Database record `person:1` already exists"),
                failed(
                    "Query",
                    "Cancelled",
                    "The query was not executed due to a cancelled transaction",
                ),
                failed("Query", "NotExecuted", "Cannot COMMIT: the transaction was aborted"),
            ]),
        );
        const batch = transactionOn({
            transport: transport.shape,
            session: undefined,
            admit: Effect.void,
        });
        const exit = await run(
            Effect.flip(batch(["CREATE person:2", "CREATE person:1", "RETURN 3"])),
        );
        const error = Exit.isSuccess(exit) ? exit.value : undefined;
        expect(error).toBeInstanceOf(SurrealAlreadyExistsError);
        expect(error instanceof SurrealAlreadyExistsError && error.statement).toBe(2);
    });

    test("a conflict reported on the COMMIT, after a failure for every statement, is the cause", async () => {
        const transport = scriptedTransport(() =>
            Effect.succeed([
                ok(null),
                failed("Query", "NotExecuted"),
                failed("Query", "TransactionConflict"),
            ]),
        );
        const exit = await run(
            Effect.flip(
                transactionOn({
                    transport: transport.shape,
                    session: undefined,
                    admit: Effect.void,
                })(["UPDATE a"]),
            ),
        );
        const error = Exit.isSuccess(exit) ? exit.value : undefined;
        expect(error).toBeInstanceOf(SurrealQueryError);
        expect(error instanceof SurrealQueryError && error.details?.kind).toBe(
            "TransactionConflict",
        );
    });
});

describe("decision 37: a conflict is repeated only for the batch, and only when asked", () => {
    const conflictThenOk = () => {
        let attempts = 0;
        return scriptedTransport(() => {
            attempts += 1;
            return Effect.succeed(
                attempts === 1
                    ? [ok(null), failed("Query", "TransactionConflict"), ok(null)]
                    : [ok(null), ok("done"), ok(null)],
            );
        });
    };

    test("without retryConflicts a conflict is the failure, and the batch is sent once", async () => {
        const transport = conflictThenOk();
        const exit = await run(
            transactionOn({ transport: transport.shape, session: undefined, admit: Effect.void })([
                "UPDATE a",
            ]),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(transport.calls).toHaveLength(1);
    });

    test("with retryConflicts the whole batch is sent again, and its second answer is the answer", async () => {
        const transport = conflictThenOk();
        const batch = transactionOn({
            transport: transport.shape,
            session: undefined,
            admit: Effect.void,
        });
        const exit = await run(batch(["UPDATE a"], { retryConflicts: Schedule.recurs(3) }));
        expect(exit).toStrictEqual(Exit.succeed(["done"]));
        expect(transport.calls).toHaveLength(2);
        expect(transport.calls[1]?.params).toStrictEqual(transport.calls[0]?.params);
    });

    // 2.x `unit/transaction.test.ts`, "retries a conflict even though the error which arrives
    // first is not one": the statement the conflict cancelled fails first, the COMMIT last.
    test("a conflict on the COMMIT, after a statement it cancelled, is repeated", async () => {
        let attempts = 0;
        const transport = scriptedTransport(() => {
            attempts += 1;
            return Effect.succeed(
                attempts === 1
                    ? [
                          ok(null),
                          failed("Query", "NotExecuted"),
                          failed("Query", "TransactionConflict"),
                      ]
                    : [ok(null), ok("done"), ok(null)],
            );
        });
        const batch = transactionOn({
            transport: transport.shape,
            session: undefined,
            admit: Effect.void,
        });
        const exit = await run(batch(["UPDATE a"], { retryConflicts: Schedule.recurs(3) }));
        expect(exit).toStrictEqual(Exit.succeed(["done"]));
        expect(transport.calls).toHaveLength(2);
    });

    test("a failure that is not a conflict is not repeated, whatever the schedule", async () => {
        const transport = scriptedTransport(() =>
            Effect.succeed([ok(null), failed("AlreadyExists", undefined), ok(null)]),
        );
        const batch = transactionOn({
            transport: transport.shape,
            session: undefined,
            admit: Effect.void,
        });
        const exit = await run(
            Effect.flip(batch(["CREATE a:1"], { retryConflicts: Schedule.forever })),
        );
        expect(Exit.isSuccess(exit) && exit.value).toBeInstanceOf(SurrealAlreadyExistsError);
        expect(transport.calls).toHaveLength(1);
    });

    test("when the schedule gives up, the last conflict is the failure", async () => {
        const transport = scriptedTransport(() =>
            Effect.succeed([ok(null), failed("Query", "TransactionConflict"), ok(null)]),
        );
        const batch = transactionOn({
            transport: transport.shape,
            session: undefined,
            admit: Effect.void,
        });
        const exit = await run(
            Effect.flip(batch(["UPDATE a"], { retryConflicts: Schedule.recurs(2) })),
        );
        expect(Exit.isSuccess(exit) && exit.value).toBeInstanceOf(SurrealQueryError);
        expect(transport.calls).toHaveLength(3);
    });
});

describe("decision 11, as ruled: a batch that holds its own BEGIN, COMMIT or CANCEL is refused", () => {
    const refusal = (index: number, statement: "BEGIN" | "COMMIT" | "CANCEL") =>
        new SurrealEncodeError({
            path: `queries[${index}]`,
            cause: { reason: "transaction-control", index, statement },
        });

    for (const [query, statement] of [
        ["COMMIT", "COMMIT"],
        ["BEGIN", "BEGIN"],
        ["CANCEL", "CANCEL"],
        ["commit transaction", "COMMIT"],
        ["BEGIN TRANSACTION", "BEGIN"],
        ["Cancel Transaction;", "CANCEL"],
        ["  -- a comment\n/* another */ # and one more\n\tCOMMIT", "COMMIT"],
        // A line comment ends at a carriage return and at the Unicode line and paragraph
        // separators too: 3.3.4 and 2.3.7 run the statement after each
        ["-- a comment\rCOMMIT", "COMMIT"],
        ["# a comment COMMIT", "COMMIT"],
        ["// a comment CANCEL", "CANCEL"],
        ["CREATE a:1; COMMIT; CREATE a:2", "COMMIT"],
        ["LET $r = /[(]/; COMMIT", "COMMIT"],
        // An operator word where a value goes is a name, and the / after it divides
        ["RETURN AND / 2; COMMIT; RETURN 1 / 1", "COMMIT"],
        ["RETURN NOT / 2; CANCEL; RETURN 1 / 1", "CANCEL"],
        ["UPSERT a:1 SET n = /x{/ ; CANCEL", "CANCEL"],
    ] as const) {
        test(`${JSON.stringify(query)} is refused as not sent, and nothing is sent`, async () => {
            const transport = scriptedTransport(() => Effect.die("nothing is sent"));
            const batch = transactionOn({
                transport: transport.shape,
                session: undefined,
                admit: Effect.void,
            });
            const exit = await run(batch(["CREATE fixture:one", query, "THROW 'stop'"]));
            expect(failureOf(exit)).toStrictEqual(refusal(1, statement));
            expect(transport.calls).toHaveLength(0);
        });
    }

    test("a BoundQuery is read as its text, and its index is the one named", async () => {
        const transport = scriptedTransport(() => Effect.die("nothing is sent"));
        const batch = transactionOn({
            transport: transport.shape,
            session: undefined,
            admit: Effect.void,
        });
        const exit = await run(batch([surql`CANCEL`]));
        expect(failureOf(exit)).toStrictEqual(refusal(0, "CANCEL"));
        expect(transport.calls).toHaveLength(0);
    });

    test("with retryConflicts the refusal is not repeated, and nothing is sent", async () => {
        const transport = scriptedTransport(() => Effect.die("nothing is sent"));
        const batch = transactionOn({
            transport: transport.shape,
            session: undefined,
            admit: Effect.void,
        });
        const exit = await run(batch(["COMMIT"], { retryConflicts: Schedule.forever }));
        expect(failureOf(exit)).toStrictEqual(refusal(0, "COMMIT"));
        expect(transport.calls).toHaveLength(0);
    });

    for (const query of [
        "CREATE a SET note = 'COMMIT'",
        'CREATE a SET note = "BEGIN; CANCEL"',
        "-- COMMIT\nCREATE a",
        "/* BEGIN */ CREATE a",
        "# CANCEL\nCREATE a",
        "IF true { COMMIT }",
        "CREATE `COMMIT`",
        "CREATE ⟨CANCEL⟩",
        "SELECT * FROM committed",
        "CREATE a SET begin = 1, commit = 2",
        "CREATE a SET pattern = /;COMMIT/",
    ]) {
        test(`${JSON.stringify(query)} hides the keyword, and is sent`, async () => {
            const transport = scriptedTransport(() =>
                Effect.succeed([ok(null), ok("done"), ok(null)]),
            );
            const batch = transactionOn({
                transport: transport.shape,
                session: undefined,
                admit: Effect.void,
            });
            expect(await run(batch([query]))).toStrictEqual(Exit.succeed(["done"]));
            expect(transport.calls).toHaveLength(1);
        });
    }
});

describe("ruling 13: a RETURN in a batch, as 2.2.2 treated it", () => {
    const refusal = (index: number, reason: "return-before-end" | "return-replaces-results") =>
        new SurrealEncodeError({ path: `queries[${index}]`, cause: { reason, index } });
    const batchOn = (capabilities?: ReadonlyArray<"transactions">) => {
        const transport = scriptedTransport(
            () => Effect.succeed([ok(null), ok({}), ok(7), ok(null)]),
            capabilities,
        );
        const batch = transactionOn({
            transport: transport.shape,
            session: undefined,
            admit: Effect.void,
        });
        return { transport, batch };
    };

    test("a RETURN followed by another statement is refused, naming its query, and nothing is sent", async () => {
        const { transport, batch } = batchOn();
        const exit = await run(batch(["CREATE person:a", "RETURN 1", "CREATE person:b"]));
        expect(failureOf(exit)).toStrictEqual(refusal(1, "return-before-end"));
        expect(transport.calls).toHaveLength(0);
    });

    test("a RETURN followed by a statement of its own query is refused too", async () => {
        const { transport, batch } = batchOn();
        const exit = await run(batch(["RETURN 1; CREATE person:b"]));
        expect(failureOf(exit)).toStrictEqual(refusal(0, "return-before-end"));
        expect(transport.calls).toHaveLength(0);
    });

    test("a RETURN after a regex that holds a bracket is seen, and nothing is sent", async () => {
        const { transport, batch } = batchOn();
        const exit = await run(
            batch(["UPSERT ret:before SET n = 1; LET $r = /[(]/; RETURN 14", "UPSERT ret:after"]),
        );
        expect(failureOf(exit)).toStrictEqual(refusal(0, "return-before-end"));
        expect(transport.calls).toHaveLength(0);
    });

    test("a RETURN last is sent, from 3.0, and its value is its result", async () => {
        const { transport, batch } = batchOn();
        expect(await run(batch(["CREATE person:a", "RETURN 7"]))).toStrictEqual(
            Exit.succeed([{}, 7]),
        );
        expect(transport.calls).toHaveLength(1);
    });

    test("before 3.0 a RETURN is refused even last, and nothing is sent", async () => {
        const { transport, batch } = batchOn([]);
        const exit = await run(batch(["CREATE person:b", "RETURN 7"]));
        expect(failureOf(exit)).toStrictEqual(refusal(1, "return-replaces-results"));
        expect(transport.calls).toHaveLength(0);
    });

    test("before 3.0 a batch with no RETURN is sent, and each statement's result is given", async () => {
        // 2.x's "is not a problem before SurrealDB 3.0 when there is none": a server before 3.0
        // reports no result for the BEGIN and the COMMIT, so every result is a query's.
        const transport = scriptedTransport(() => Effect.succeed([ok("a"), ok("b")]), []);
        const batch = transactionOn({
            transport: transport.shape,
            session: undefined,
            admit: Effect.void,
        });
        expect(await run(batch(["'a'", "'b'"]))).toStrictEqual(Exit.succeed(["a", "b"]));
        expect(transport.calls).toHaveLength(1);
    });

    describe("the RETURN cases of 2.2.2's compose-queries.test.ts", () => {
        const sent = async (
            queries: ReadonlyArray<string>,
            capabilities?: Array<"transactions">,
        ) => {
            const { transport, batch } = batchOn(capabilities);
            const exit = await run(batch(queries));
            return { exit, calls: transport.calls.length };
        };

        test("a RETURN as the last statement is sent", async () => {
            for (const queries of [
                ["CREATE a", "RETURN 1"],
                ["CREATE a; RETURN 1"],
                ["RETURN 1"],
            ]) {
                expect((await sent(queries)).calls).toBe(1);
            }
        });

        test("a RETURN followed by a statement of the next query is refused at its own", async () => {
            const { exit, calls } = await sent(["RETURN 1", "CREATE a"]);
            expect(failureOf(exit)).toStrictEqual(refusal(0, "return-before-end"));
            expect(calls).toBe(0);
        });

        test("two RETURN statements in a row are refused at the first", async () => {
            const { exit, calls } = await sent(["RETURN 1", "RETURN 2"]);
            expect(failureOf(exit)).toStrictEqual(refusal(0, "return-before-end"));
            expect(calls).toBe(0);
        });

        test("a RETURN clause and a value block do not end the transaction", async () => {
            for (const queries of [
                [
                    "CREATE a RETURN AFTER",
                    "UPDATE a SET b = 1 RETURN NONE",
                    "DELETE a RETURN BEFORE",
                    "INSERT INTO a { b: 1 } RETURN VALUE b",
                ],
                ["LET $a = 1", "$a + 1", "SELECT * FROM a", "(1 + 2)", "{ a: 1 }"],
                ["LET $a = { LET $b = 1; $b }", "SELECT * FROM a"],
            ]) {
                expect((await sent(queries)).calls).toBe(1);
            }
        });

        test("a transaction statement after a RETURN is refused as the statement it is", async () => {
            const { exit, calls } = await sent(["RETURN 1", "COMMIT"]);
            expect(failureOf(exit)).toStrictEqual(
                new SurrealEncodeError({
                    path: "queries[1]",
                    cause: { reason: "transaction-control", index: 1, statement: "COMMIT" },
                }),
            );
            expect(calls).toBe(0);
        });

        test("before 3.0 every RETURN statement is refused, last or alone, and nothing else", async () => {
            for (const [queries, index] of [
                [["CREATE a", "RETURN 1"], 1],
                [["RETURN 1"], 0],
                [["CREATE a; RETURN 1"], 0],
            ] as const) {
                const { exit, calls } = await sent(queries, []);
                expect(failureOf(exit)).toStrictEqual(refusal(index, "return-replaces-results"));
                expect(calls).toBe(0);
            }
            const allowed = await sent(
                [
                    "CREATE a RETURN AFTER",
                    "LET $a = { LET $b = 1; $b }",
                    "$a + 1",
                    "SELECT * FROM a",
                ],
                [],
            );
            expect(allowed.calls).toBe(1);
            const commit = await sent(["COMMIT"], []);
            expect(failureOf(commit.exit)).toStrictEqual(
                new SurrealEncodeError({
                    path: "queries[0]",
                    cause: { reason: "transaction-control", index: 0, statement: "COMMIT" },
                }),
            );
        });
    });

    test("the keywords in strings are sent", async () => {
        const { transport, batch } = batchOn();
        await run(batch(["CREATE ONLY note SET text = 'BEGIN; COMMIT; CANCEL; RETURN 1;'"]));
        expect(transport.calls).toHaveLength(1);
    });
});

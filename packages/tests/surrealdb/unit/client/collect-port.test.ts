/**
 * Ported from `packages/tests/surrealdb/unit/collect.test.ts` of 2.2.2, each case by its 2.x name,
 * on the test transport. `Query#collect()` is `query`, which fails with the failure that made the
 * query fail (`causeOf` in `answers.ts`); `responses()` is `queryAnswers`; `collect(0, 2)` is the
 * caller's indexing of the whole result; awaiting a query is running its Effect (decision 9).
 *
 * The answer of a buffered `query` comes whole, so 2.2.2's cases of how far it read ("It had to
 * read to the end", "stops reading at the error") ask only which failure is given. The cases of
 * `retry()` have no 3.0 form: `Query#retry` is removed (decision 37), and a unit the SDK made
 * atomic repeats a conflict by a schedule (`unit/client/retry-port.test.ts`). `stream()` is
 * `queryStream`, whose failed statement is a chunk of its own
 * (`unit/client/streamed-results.test.ts`).
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { SurrealThrownError, SurrealValidationError } from "../../../../sdk/src/errors.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import * as TestTransport from "../../../../sdk/src/testing/TestTransport.ts";

type Entry = Record<string, unknown>;

const ok = (result?: unknown): Entry => ({ status: "OK", time: "1ms", result });
/** A failed statement as the server sends it: its detail wrapped once more, its message in result. */
const fail = (kind: string, message: string, detail?: string): Entry => ({
    status: "ERR",
    time: "1ms",
    result: message,
    kind,
    ...(detail === undefined ? {} : { details: { kind, details: { kind: detail } } }),
});
const notExecuted = () =>
    fail("Query", "The query was not executed due to a failed transaction", "NotExecuted");
const cancelled = () =>
    fail("Query", "The query was not executed due to a cancelled transaction", "Cancelled");
const abortedCommit = () =>
    fail("Query", "Cannot COMMIT: the transaction was aborted due to a prior error", "NotExecuted");
const thrown = (message = "boom") => fail("Thrown", `An error occurred: ${message}`);
const conflict = () =>
    fail(
        "Query",
        "Cannot COMMIT: Transaction conflict: Write conflict. This transaction can be retried",
        "TransactionConflict",
    );

/** Runs `body` on a client whose server answers every query with `entries`. */
const against = <A, E>(
    entries: ReadonlyArray<Entry>,
    body: (db: Surreal["Service"]) => Effect.Effect<A, E>,
) =>
    Effect.runPromiseExit(
        Effect.scoped(Effect.flatMap(Effect.service(Surreal), body)).pipe(
            Effect.provide(
                Surreal.layer().pipe(
                    Layer.provideMerge(
                        TestTransport.layer({ script: { query: () => Effect.succeed(entries) } }),
                    ),
                ),
            ),
        ),
    );

/** The failure of a query against `entries`: its tag, message and statement. */
const failureOf = async (entries: ReadonlyArray<Entry>) => {
    const exit = await against(entries, (db) => db.query("RETURN 1"));
    const found = Exit.findErrorOption(exit);
    if (found._tag === "None") throw new Error("the query did not fail");
    return found.value;
};

describe("Query.collect() of a query which holds a transaction (2.x unit/collect.test.ts)", () => {
    test("throws the error which made it fail, not the first one", async () => {
        const error = await failureOf([
            ok(),
            notExecuted(),
            thrown(),
            cancelled(),
            abortedCommit(),
        ]);
        expect(error).toBeInstanceOf(SurrealThrownError);
        expect(error).toMatchObject({ statement: 2, message: "An error occurred: boom" });
    });

    test("throws a conflict which is reported by the COMMIT, after the rest", async () => {
        const error = await failureOf([ok(), notExecuted(), notExecuted(), conflict()]);
        expect(error).toMatchObject({
            _tag: "SurrealQueryError",
            statement: 3,
            details: { kind: "TransactionConflict" },
        });
    });

    test("awaiting the query throws it as well", async () => {
        // Running the query's Effect is the one way to have its answer.
        const error = await failureOf([ok(), notExecuted(), conflict()]);
        expect(error).toMatchObject({ statement: 2, details: { kind: "TransactionConflict" } });
    });

    test("throws the first error when there is nothing but consequences", async () => {
        const error = await failureOf([ok(), notExecuted(), cancelled()]);
        expect(error).toMatchObject({ statement: 1, details: { kind: "NotExecuted" } });
    });

    test("stops reading at the error which made it fail", async () => {
        const error = await failureOf([
            ok(),
            notExecuted(),
            thrown(),
            cancelled(),
            abortedCommit(),
        ]);
        expect(error).toBeInstanceOf(SurrealThrownError);
        expect(error).toMatchObject({ statement: 2 });
    });

    test("throws an error of a statement which was not asked for", async () => {
        // The caller picks a statement from the whole result, so the failure comes first.
        const error = await failureOf([ok("a"), notExecuted(), thrown()]);
        expect(error).toMatchObject({ statement: 2 });
    });

    test("collects the results of one which went through", async () => {
        const exit = await against([ok(), ok("a"), ok("b"), ok()], (db) => db.query("RETURN 1"));
        expect(exit).toEqual(Exit.succeed([undefined, "a", "b", undefined]));
    });

    test("responses() reports every error as the server sent it", async () => {
        const exit = await against([ok(), notExecuted(), conflict()], (db) =>
            db.queryAnswers("RETURN 1"),
        );
        if (!Exit.isSuccess(exit)) throw new Error("queryAnswers failed");
        expect(exit.value.map((answer) => answer.ok)).toEqual([true, false, false]);
        expect(exit.value[1]).toMatchObject({ error: { details: { kind: "NotExecuted" } } });
        expect(exit.value[2]).toMatchObject({
            error: { details: { kind: "TransactionConflict" } },
        });
    });
});

describe("Query.collect() of a query which does not hold a transaction (2.x unit/collect.test.ts)", () => {
    test("throws the first error, and stops reading there, as it always has", async () => {
        const error = await failureOf([ok(1), thrown("first"), ok(3), thrown("second")]);
        expect(error).toMatchObject({ statement: 1, message: "An error occurred: first" });
    });

    test("throws a failure of the first statement", async () => {
        const error = await failureOf([fail("Validation", "nope"), ok(2)]);
        expect(error).toBeInstanceOf(SurrealValidationError);
        expect(error).toMatchObject({ statement: 0 });
    });

    test("throws an error of a statement which was not asked for", async () => {
        const error = await failureOf([ok(1), thrown("first"), ok(3)]);
        expect(error).toMatchObject({ statement: 1 });
    });

    test("throws an error of the request as it is", async () => {
        const exit = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.flatMap(Effect.service(Surreal), (db) => db.query("RETURN 1")),
            ).pipe(
                Effect.provide(
                    Surreal.layer().pipe(
                        Layer.provideMerge(
                            TestTransport.layer({
                                script: {
                                    query: () =>
                                        Effect.fail(
                                            new SurrealValidationError({
                                                code: -32700,
                                                message: "Parse error",
                                                details: undefined,
                                                statement: undefined,
                                            }),
                                        ),
                                },
                            }),
                        ),
                    ),
                ),
            ),
        );
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" ? found.value : undefined).toMatchObject({
            _tag: "SurrealValidationError",
            message: "Parse error",
            statement: undefined,
        });
    });

    test("collects the results of one which went through", async () => {
        const exit = await against([ok(1), ok(2), ok(3)], (db) =>
            Effect.map(db.query("RETURN 1"), (results) => [results[0], results[2]]),
        );
        expect(exit).toEqual(Exit.succeed([1, 3]));
    });

    test("an error is still an error of its kind", async () => {
        const error = await failureOf([ok(), notExecuted(), thrown()]);
        expect(error).toBeInstanceOf(SurrealThrownError);
    });
});

/**
 * Ported from 2.x `integration/transactions.test.ts`: what a server does with a `RETURN` at the
 * top level of a transaction written by hand, which is why `transaction([...])` refuses one
 * before the end of a batch (ruling 13). Before 3.4.0 it ends the transaction early: the
 * statements after it do not run, and what came before still commits. From 3.4.0 it is a value
 * of its own, and the statements after it run and commit.
 */
import { describe, expect, test } from "bun:test";
import { RecordId, Surreal, SurrealEncodeError } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import { codecServer, over } from "../codec/server.ts";
import { gatedBy, returnIsAValue, serverBefore } from "../server-version.ts";
import { notRunnable } from "../skip.ts";

const { client } = codecServer(4);

const transaction = "BEGIN; CREATE person:a; RETURN 1; CREATE person:b; COMMIT;";

/** The results of the transaction written by hand, and the people stored after it. */
const ran = (database: number) =>
    over(
        client("ws", database),
        Effect.flatMap(Surreal, (db) =>
            Effect.gen(function* () {
                yield* db.query("DEFINE TABLE person SCHEMALESS");
                const results = yield* db.query(transaction);
                const [people] = yield* db.query("SELECT VALUE id FROM person ORDER BY id");
                return { results, people };
            }),
        ),
    );

const valueFrom = gatedBy(returnIsAValue);

describe("a RETURN in a transaction written by hand", () => {
    const early =
        "a RETURN ends a transaction early, which is why transaction() does not allow one";
    if (valueFrom === undefined) {
        notRunnable(early, `SurrealDB from ${returnIsAValue.from} reads a RETURN as a value`);
    } else {
        test(early, async () => {
            // The statements after the RETURN are skipped, yet this still commits
            const { people } = await ran(1);
            expect(people).toEqual([new RecordId("person", "a")]);
        });
    }

    const value = "a RETURN in a transaction is a value and later statements still run";
    if (valueFrom !== undefined) notRunnable(value, valueFrom);
    else {
        test(value, async () => {
            // BEGIN, CREATE, RETURN, CREATE and COMMIT take a slot each
            const { results, people } = await ran(2);
            expect(results).toHaveLength(5);
            expect(results[2]).toBe(1);
            expect(people).toEqual([new RecordId("person", "a"), new RecordId("person", "b")]);
        });
    }
});

describe("a batch with a possible nested return before a write", () => {
    for (const [transport, database] of [
        ["ws", 3],
        ["http", 4],
    ] as const) {
        test(`${transport} refuses the whole batch on older versions or executes both writes on 4.x`, async () => {
            const outcome = await over(
                client(transport, database),
                Effect.flatMap(Surreal, (db) =>
                    Effect.gen(function* () {
                        yield* db.query(
                            "DEFINE TABLE counter SCHEMALESS; CREATE counter:one SET n = 0",
                        );
                        return yield* Effect.match(
                            db.transaction([
                                "UPDATE counter:one SET n = 1 RETURN NONE",
                                "IF true { RETURN 1 }",
                                "UPDATE counter:one SET n = 2 RETURN NONE",
                            ]),
                            { onFailure: (error) => error, onSuccess: (answers) => answers.length },
                        );
                    }),
                ),
            );
            // Observe the committed state after closing the writer's connection.
            const [stored] = await over(
                client("ws", database),
                Effect.flatMap(Surreal, (db) => db.query("SELECT VALUE n FROM counter:one")),
            );
            if (serverBefore("4.0.0")) {
                expect(stored).toEqual([0]);
                expect(outcome).toStrictEqual(
                    new SurrealEncodeError({
                        path: "queries[1]",
                        cause: {
                            reason: serverBefore("3.0.0")
                                ? "return-replaces-results"
                                : "return-before-end",
                            index: 1,
                        },
                    }),
                );
            } else {
                expect(stored).toEqual([2]);
                expect(outcome).toBe(3);
            }
        });
    }
});

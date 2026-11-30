/**
 * Ported from 2.x `integration/transactions.test.ts`: what a server does with a `RETURN` at the
 * top level of a transaction written by hand, which is why `transaction([...])` refuses one
 * before the end of a batch (ruling 13). Before 3.4.0 it ends the transaction early: the
 * statements after it do not run, and what came before still commits. From 3.4.0 it is a value
 * of its own, and the statements after it run and commit.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { RecordId, Surreal } from "surrealdb";
import { codecServer, over } from "../codec/server.ts";
import { gatedBy, returnIsAValue } from "../server-version.ts";
import { notRunnable } from "../skip.ts";

const { client } = codecServer(2);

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

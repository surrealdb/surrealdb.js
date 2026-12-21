/**
 * Ported from 2.x `integration/query/insert.test.ts`. 3.0's `insert` names its table, where 2.x
 * read it from each record's id. One record answers a list of one, several the list of them.
 * A record whose id is a `StringRecordId` is inserted under the id it names, as 2.2.2 does. The
 * `compile` test, of
 * `ignore()` and `relation()`, is recorded on the file's row of `v3/PARITY.md`.
 */
import { expect } from "bun:test";
import { RecordId, StringRecordId, Surreal } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import { run, suite } from "../../harness.ts";
import { john, personTable } from "../fixtures.ts";

run(
    suite({
        name: "insert()",
        tests: [
            {
                name: "single (record id)",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    expect(yield* db.insert(personTable, { content: john })).toStrictEqual([john]);
                }),
            },
            {
                name: "single (string record id)",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const inserted = yield* db.insert(personTable, {
                        content: {
                            id: new StringRecordId("person:1"),
                            firstname: "John",
                            lastname: "Doe",
                        },
                    });
                    expect(inserted).toStrictEqual([
                        { id: new RecordId("person", 1), firstname: "John", lastname: "Doe" },
                    ]);
                }),
            },
            {
                name: "multiple",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const records = [
                        { id: new RecordId("person", 3), firstname: "John", lastname: "Doe" },
                        { id: new RecordId("person", 4), firstname: "Mary", lastname: "Doe" },
                    ];
                    expect(yield* db.insert(personTable, { content: records })).toStrictEqual(
                        records,
                    );
                }),
            },
        ],
    }),
);

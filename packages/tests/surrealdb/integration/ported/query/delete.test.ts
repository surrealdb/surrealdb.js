/**
 * Ported from 2.x `integration/query/delete.test.ts`. `delete` of a record id answers the record
 * it deleted, of a table every record it deleted, as 2.x does: 3.0 sends `RETURN BEFORE`. A string record id as a target is in
 * `integration/client/records.test.ts`. 2.x's `version()` is refused because SurrealDB has no `VERSION` clause for `DELETE`;
 * 3.0's `delete` takes no version, so the mistake does not compile. The `compile` test is
 * recorded on the file's row of `v3/PARITY.md`.
 */
import { expect } from "bun:test";
import { RecordId, Surreal } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import { run, suite } from "../../harness.ts";
import { byId, insertMockRecords, john, mary, personTable } from "../fixtures.ts";

run(
    suite({
        name: "delete()",
        tests: [
            {
                name: "single (record id)",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* insertMockRecords;
                    expect(yield* db.delete(new RecordId("person", 1))).toStrictEqual(john);
                    expect(yield* db.select(personTable)).toStrictEqual([mary]);
                }),
            },
            {
                name: "multiple",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* insertMockRecords;
                    expect(byId(yield* db.delete(personTable))).toStrictEqual([john, mary]);
                    expect(yield* db.select(personTable)).toStrictEqual([]);
                }),
            },
        ],
    }),
);

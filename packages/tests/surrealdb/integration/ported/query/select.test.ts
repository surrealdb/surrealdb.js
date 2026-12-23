/**
 * Ported from 2.x `integration/query/select.test.ts`. `select` of a record id answers the record,
 * of a table every record. A string record id and a record id range are targets too; that
 * case is in `integration/client/records.test.ts`, and here a range is selected with `query`. The
 * `compile` test is recorded on the file's row of `v3/PARITY.md`.
 */
import { expect } from "bun:test";
import { BoundIncluded, RecordId, RecordIdRange, Surreal, surql } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import { run, suite } from "../../harness.ts";
import { byId, insertMockRecords, john, mary, personTable } from "../fixtures.ts";

run(
    suite({
        name: "select()",
        tests: [
            {
                name: "single (record id)",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* insertMockRecords;
                    expect(yield* db.select(new RecordId("person", 1))).toStrictEqual(john);
                }),
            },
            {
                name: "multiple",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* insertMockRecords;
                    expect(byId(yield* db.select(personTable))).toStrictEqual([john, mary]);
                }),
            },
            {
                name: "range, through query",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* insertMockRecords;
                    const range = new RecordIdRange(
                        personTable,
                        new BoundIncluded(1),
                        new BoundIncluded(2),
                    );
                    const [rows] = yield* db.query(surql`SELECT * FROM ${range} ORDER BY id`);
                    expect(rows).toStrictEqual([john, mary]);
                }),
            },
        ],
    }),
);

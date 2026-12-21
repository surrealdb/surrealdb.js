/**
 * Ported from 2.x `integration/query/update.test.ts`. `update` of a record id with no content
 * answers the record as it is, and with content replaces it. A string record id as a target is
 * in `integration/client/records.test.ts`. The `merge`, `replace` and `compile` tests are recorded on the file's row of
 * `v3/PARITY.md`.
 */
import { expect } from "bun:test";
import { RecordId, Surreal } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import { run, suite } from "../../harness.ts";
import { insertMockRecords, john } from "../fixtures.ts";

run(
    suite({
        name: "update()",
        tests: [
            {
                name: "single (record id)",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* insertMockRecords;
                    expect(yield* db.update(new RecordId("person", 1))).toStrictEqual(john);
                }),
            },
            {
                name: "content",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* insertMockRecords;
                    const single = yield* db.update(new RecordId("person", 1), {
                        content: { firstname: "Peter", lastname: "Schoenveter" },
                    });
                    expect(single).toStrictEqual({
                        id: new RecordId("person", 1),
                        firstname: "Peter",
                        lastname: "Schoenveter",
                    });
                }),
            },
        ],
    }),
);

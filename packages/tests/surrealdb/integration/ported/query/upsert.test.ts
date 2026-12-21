/**
 * Ported from 2.x `integration/query/upsert.test.ts`. `upsert` of a record id that does not exist
 * makes it, with or without content. A string record id as a target is in
 * `integration/client/records.test.ts`. The `merge`,
 * `replace` and `compile` tests are recorded on the file's row of `v3/PARITY.md`.
 */
import { expect } from "bun:test";
import { RecordId, Surreal } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import { run, suite } from "../../harness.ts";

run(
    suite({
        name: "upsert()",
        tests: [
            {
                name: "single (record id)",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    expect(yield* db.upsert(new RecordId("person", 1))).toStrictEqual({
                        id: new RecordId("person", 1),
                    });
                }),
            },
            {
                name: "content",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const single = yield* db.upsert(new RecordId("person", 1), {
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

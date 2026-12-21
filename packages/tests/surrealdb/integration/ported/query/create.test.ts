/**
 * Ported from 2.x `integration/query/create.test.ts`. `create` of a record id answers the record,
 * of a table the list of what it made. A string record id is a target too; that case is in
 * `integration/client/records.test.ts`. The `compile` test of the builder's text is recorded on
 * the file's row of `v3/PARITY.md`.
 */
import { expect } from "bun:test";
import { RecordId, Surreal } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import { run, suite } from "../../harness.ts";
import { personTable } from "../fixtures.ts";

run(
    suite({
        name: "create()",
        tests: [
            {
                name: "single (record id)",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const single = yield* db.create(new RecordId("person", 1), {
                        content: { firstname: "John", lastname: "Doe" },
                    });
                    expect(single).toStrictEqual({
                        id: new RecordId("person", 1),
                        firstname: "John",
                        lastname: "Doe",
                    });
                }),
            },
            {
                name: "multiple",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const multiple = yield* db.create(personTable, {
                        content: {
                            id: new RecordId("person", 2),
                            firstname: "Mary",
                            lastname: "Doe",
                        },
                    });
                    expect(multiple).toStrictEqual([
                        { id: new RecordId("person", 2), firstname: "Mary", lastname: "Doe" },
                    ]);
                }),
            },
        ],
    }),
);

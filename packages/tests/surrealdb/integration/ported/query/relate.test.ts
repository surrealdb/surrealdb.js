/**
 * Ported from 2.x `integration/query/relate.test.ts`. `relate` makes one edge, with an id or in a
 * table, and its content goes in the options. 3.0 relates one record to one record: 2.x's
 * `multiple`, arrays on either side, does not compile (`typecheck/ported/records.ts`), and is
 * written as a `RELATE` in `query`, as here. The `compile` test and `version()`, which 3.0's
 * `relate` does not take, are recorded on the file's row of `v3/PARITY.md`.
 */
import { expect } from "bun:test";
import { RecordId, Surreal, surql } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import { run, suite } from "../../harness.ts";
import { graphTable } from "../fixtures.ts";

const from = new RecordId("edge", "in");
const to = new RecordId("edge", "out");

const isFields = (value: unknown): value is Readonly<Record<string, unknown>> =>
    typeof value === "object" && value !== null;

run(
    suite({
        name: "relate()",
        tests: [
            {
                name: "single with id",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const single = yield* db.relate(from, new RecordId("graph", 1), to, {
                        content: { num: 123 },
                    });
                    expect(single).toMatchObject({
                        id: new RecordId("graph", 1),
                        in: from,
                        out: to,
                        num: 123,
                    });
                }),
            },
            {
                name: "single with table",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const single = yield* db.relate(from, graphTable, to, {
                        content: { num: 123 },
                    });
                    expect(single).toMatchObject({ in: from, out: to, num: 123 });
                    expect(isFields(single) && single.id instanceof RecordId).toBe(true);
                    expect(
                        isFields(single) && single.id instanceof RecordId && single.id.table,
                    ).toStrictEqual(graphTable);
                }),
            },
            {
                name: "multiple: an edge from each record to each, with the list form (ruling 11)",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const ins = [new RecordId("edge", "in1"), new RecordId("edge", "in2")];
                    const outs = [new RecordId("edge", "out1"), new RecordId("edge", "out2")];
                    const edges = yield* db.relate(ins, graphTable, outs, {
                        content: { num: 456 },
                    });
                    expect(edges).toBeArrayOfSize(4);
                    expect(edges).toContainEqual(
                        expect.objectContaining({ in: ins[1], out: outs[0], num: 456 }),
                    );
                    const one = yield* db.relate(from, graphTable, outs);
                    expect(one).toBeArrayOfSize(2);
                }),
            },
            {
                name: "multiple, through query",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const ins = [new RecordId("edge", "in1")];
                    const outs = [new RecordId("edge", "out1"), new RecordId("edge", "out2")];
                    const [edges] = yield* db.query(surql`RELATE ${ins}->${graphTable}->${outs}`);
                    expect(edges).toBeArrayOfSize(2);
                }),
            },
        ],
    }),
);

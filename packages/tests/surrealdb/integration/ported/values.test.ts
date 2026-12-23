/**
 * Ported from 2.x `integration/values.test.ts`. A `Set` is sent as a set and read back as one, and
 * the server keeps one of two equal members. 2.x ran it only on a 3.x server; every server 3.0's
 * tests run on is one.
 */
import { expect } from "bun:test";
import { RecordId, Surreal } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import { run, suite } from "../harness.ts";
import { sets } from "../server-version.ts";

const setOf = (record: unknown): unknown =>
    typeof record === "object" && record !== null && "set" in record ? record.set : undefined;

run(
    suite({
        name: "values",
        tests: [
            {
                name: "sets basics",
                server: sets,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.create(new RecordId("foo", 1), {
                        content: { set: new Set(["a", "b", "c"]) },
                    });
                    const [result] = yield* db.query("SELECT * FROM ONLY foo:1");
                    expect(setOf(result)).toEqual(new Set(["a", "b", "c"]));
                }),
            },
            {
                name: "sets uniqueness",
                server: sets,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.create(new RecordId("foo", 2), {
                        content: {
                            set: new Set([
                                new RecordId("hello", "world"),
                                new RecordId("hello", "world"),
                            ]),
                        },
                    });
                    const [result] = yield* db.query("SELECT * FROM ONLY foo:2");
                    expect(setOf(result)).toHaveLength(1);
                }),
            },
        ],
    }),
);

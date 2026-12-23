/**
 * Ported from 2.x `integration/query/query.test.ts`. `query` answers one entry per statement,
 * and `queryRows` streams the rows of one statement where the transport has
 * `Capability.Streaming`. A query is text or a `BoundQuery`, whose values are bindings. What 3.0
 * does not have is recorded on the file's row of `v3/PARITY.md`.
 */
import { expect } from "bun:test";
import { RecordId, Surreal, surql } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { run, suite } from "../../harness.ts";
import { streaming } from "../../server-version.ts";

run(
    suite({
        name: "query()",
        tests: [
            {
                name: "a query answers one entry per statement",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query(`UPSERT hello:world CONTENT { hello: "world" }`);
                    expect(yield* db.query("RETURN hello:world.hello")).toStrictEqual(["world"]);
                }),
            },
            {
                name: "the entries of specific statements",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const [first, , third] = yield* db.query("RETURN 1; RETURN 2; RETURN 3");
                    expect([first, third]).toStrictEqual([1, 3]);
                }),
            },
            {
                name: "bound query",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const record = new RecordId("hello", "world");
                    const [result] = yield* db.query(surql`RETURN ${record}`);
                    expect(result instanceof RecordId && result.equals(record)).toBe(true);
                }),
            },
        ],
    }),
);

run(
    suite({
        name: "queryRows()",
        needs: ["streaming"],
        tests: [
            {
                name: "stream query results",
                server: streaming,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query(`CREATE |foo:1..100| CONTENT { hello: "world" }`);
                    const rows = yield* Stream.runCollect(db.queryRows("SELECT * FROM foo"));
                    // From 3.x a range is exclusive of its end.
                    expect(rows).toHaveLength(99);
                    expect(
                        rows.every(
                            (row) =>
                                typeof row === "object" &&
                                row !== null &&
                                "hello" in row &&
                                row.hello === "world",
                        ),
                    ).toBe(true);
                }),
            },
            {
                name: "stream single result query",
                server: streaming,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const rows = yield* Stream.runCollect(db.queryRows(`RETURN { foo: "bar" }`));
                    expect(rows).toStrictEqual([{ foo: "bar" }]);
                }),
            },
        ],
    }),
);

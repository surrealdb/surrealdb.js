/**
 * Ported from 2.x `integration/query/params.test.ts`. A variable set on the session is seen by
 * its queries, and one unset is gone. 2.x's `retrieve state` read `surreal.parameters`; 3.0 shows
 * the caller none of the session's state (decision 35), so there is nothing to read, and the
 * session's type has no such field (`typecheck/ported/records.ts`).
 */
import { expect } from "bun:test";
import { Surreal } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import { run, suite } from "../../harness.ts";

run(
    suite({
        name: "let() / unset()",
        tests: [
            {
                name: "define param",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.set("hello", "world");
                    expect(yield* db.query("RETURN $hello")).toStrictEqual(["world"]);
                }),
            },
            {
                name: "unset param",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.set("hello", "world");
                    yield* db.unset("hello");
                    const [result] = yield* db.query("RETURN $hello");
                    expect(result).toBeUndefined();
                }),
            },
        ],
    }),
);

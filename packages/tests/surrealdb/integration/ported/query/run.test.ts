/**
 * Ported from 2.x `integration/query/run.test.ts`. `run` calls a built-in function with its
 * arguments, each sent as a binding. The `compile` test is recorded on the file's row of
 * `v3/PARITY.md`.
 */
import { expect } from "bun:test";
import { Surreal } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import { run, suite } from "../../harness.ts";

run(
    suite({
        name: "run()",
        tests: [
            {
                name: "run",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    expect(yield* db.run("array::add", [[1, 2], 3])).toMatchObject([1, 2, 3]);
                }),
            },
        ],
    }),
);

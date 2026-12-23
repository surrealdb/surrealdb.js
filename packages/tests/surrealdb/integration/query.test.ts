/**
 * The first suites on the harness: what every transport can do, and live queries, which only
 * the transports with `Capability.Live` run. Each runs over every target that can run it, from
 * this one definition; a target whose layer is not built yet is reported as skipped.
 */
import { expect } from "bun:test";
import { Surreal, Table } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { run, suite } from "./harness.ts";

run(
    suite({
        name: "query",
        tests: [
            {
                name: "each statement has its own answer",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const answers = yield* db.query("RETURN 1; RETURN 'two'");
                    expect(answers).toEqual([1, "two"]);
                }),
            },
            {
                name: "a record that is created is selected back",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.create(new Table("person"), { content: { name: "Ada" } });
                    const people = yield* db.select(new Table("person"));
                    expect(people).toMatchObject([{ name: "Ada" }]);
                }),
            },
        ],
    }),
);

run(
    suite({
        name: "live",
        needs: ["live"],
        tests: [
            {
                name: "a live query sees a record that is created after it",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    // A server of 3.x registers a live query only on a table that exists.
                    yield* db.query("DEFINE TABLE IF NOT EXISTS person");
                    const live = yield* db.live(new Table("person"));
                    yield* db.create(new Table("person"), { content: { name: "Ada" } });
                    const [event] = yield* Stream.runCollect(Stream.take(live.events, 1));
                    expect(event).toMatchObject({ action: "CREATE", value: { name: "Ada" } });
                }),
            },
        ],
    }),
);

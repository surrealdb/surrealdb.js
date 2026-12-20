import { describe, expect, test } from "bun:test";
import { SurrealClient } from "@surrealdb/effect";
import * as SurrealSchema from "@surrealdb/effect/schema";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { RecordId, Table } from "surrealdb";
import { outcome, runWith } from "../helpers";

const counter = new Table("counter");
const c = new RecordId("counter", "c");

const Counter = Schema.Struct({ id: SurrealSchema.RecordId, n: Schema.Number });

const seed = SurrealClient.request((db) => db.query("CREATE counter:c SET n = 0"));

const write = (n: number) => SurrealClient.request((db) => db.update(c).merge({ n }));

/** How many live queries the server holds on the counter table */
const liveQueries = SurrealClient.request((db) => db.query("INFO FOR TABLE counter"), {
    schema: Schema.Tuple([Schema.Struct({ lives: Schema.Record(Schema.String, Schema.Unknown) })]),
}).pipe(Effect.map(([info]) => Object.keys(info.lives).length));

/** Waits until the server holds `count` live queries on the counter table */
const liveQueriesReach = (count: number) =>
    Effect.gen(function* () {
        while ((yield* liveQueries) !== count) yield* Effect.sleep("25 millis");
        return count;
    }).pipe(Effect.timeout("5 seconds"));

describe("live", () => {
    test("delivers each change in order, decoded by a schema", async () => {
        const values = await runWith(
            Effect.gen(function* () {
                yield* seed;
                const fiber = yield* SurrealClient.live((db) => db.live(counter), {
                    schema: Counter,
                }).pipe(Stream.take(3), Stream.runCollect, Effect.forkChild);
                yield* liveQueriesReach(1);
                yield* write(1);
                yield* write(2);
                yield* write(3);
                const changes = yield* Fiber.join(fiber).pipe(Effect.timeout("5 seconds"));
                return [...changes].map((change) => change.value.n);
            }),
        );

        expect(values).toEqual([1, 2, 3]);
    });

    test("leaving the Stream kills the live query on the server", async () => {
        const [during, after] = await runWith(
            Effect.gen(function* () {
                yield* seed;
                const fiber = yield* SurrealClient.live((db) => db.live(counter)).pipe(
                    Stream.take(1),
                    Stream.runDrain,
                    Effect.forkChild,
                );
                const during = yield* liveQueriesReach(1);
                yield* write(1);
                yield* Fiber.join(fiber);
                return [during, yield* liveQueriesReach(0)];
            }),
        );

        expect(during).toBe(1);
        expect(after).toBe(0);
    });

    test("interrupting the Stream kills the live query on the server", async () => {
        const after = await runWith(
            Effect.gen(function* () {
                yield* seed;
                const fiber = yield* SurrealClient.live((db) => db.live(counter)).pipe(
                    Stream.runDrain,
                    Effect.forkChild,
                );
                yield* liveQueriesReach(1);
                yield* Fiber.interrupt(fiber);
                return yield* liveQueriesReach(0);
            }),
        );

        expect(after).toBe(0);
    });

    test('a reader which falls behind a buffer bounded with "error" fails with reason LiveQueryError', async () => {
        const exit = await runWith(
            Effect.gen(function* () {
                yield* seed;
                const fiber = yield* SurrealClient.live((db) => db.live(counter), {
                    buffer: { capacity: 2, onOverflow: "error" },
                }).pipe(
                    // A reader much slower than the writes
                    Stream.tap(() => Effect.sleep("200 millis")),
                    Stream.runDrain,
                    Effect.exit,
                    Effect.forkChild,
                );
                yield* liveQueriesReach(1);
                for (let n = 1; n <= 20; n++) yield* write(n);
                return yield* Fiber.join(fiber).pipe(Effect.timeout("10 seconds"));
            }),
        );

        expect(outcome(exit)).toBe("LiveQueryError");
    });

    test('a buffer bounded with "drop-oldest" keeps the reader on the newest changes', async () => {
        const values = await runWith(
            Effect.gen(function* () {
                yield* seed;
                const fiber = yield* SurrealClient.live((db) => db.live(counter), {
                    buffer: { capacity: 2 },
                    schema: Counter,
                }).pipe(
                    Stream.tap(() => Effect.sleep("100 millis")),
                    Stream.map((change) => change.value.n),
                    Stream.takeUntil((n) => n === 20),
                    Stream.runCollect,
                    Effect.forkChild,
                );
                yield* liveQueriesReach(1);
                for (let n = 1; n <= 20; n++) yield* write(n);
                return [...(yield* Fiber.join(fiber).pipe(Effect.timeout("10 seconds")))];
            }),
        );

        expect(values.at(-1)).toBe(20);
        expect(values.length).toBeLessThan(20);
    });
});

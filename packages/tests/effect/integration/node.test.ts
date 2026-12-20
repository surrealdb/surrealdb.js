import { describe, expect, test } from "bun:test";
import { SurrealClient } from "@surrealdb/effect";
import * as SurrealSchema from "@surrealdb/effect/schema";
import { createNodeEngines } from "@surrealdb/node";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { createRemoteEngines, Table } from "surrealdb";
import { outcome } from "../helpers";

/** An in-memory database on the embedded Node engine, with no server */
const Embedded = SurrealClient.layer("mem://", {
    driver: { engines: { ...createRemoteEngines(), ...createNodeEngines() } },
    connect: { namespace: "effect", database: "embedded" },
});

const Item = Schema.Struct({ id: SurrealSchema.RecordId, n: Schema.Number });

describe("the embedded Node engine", () => {
    test("answers requests and streams, and runs transactions", async () => {
        const [items, streamed, committed] = await Effect.runPromise(
            Effect.gen(function* () {
                yield* SurrealClient.request((db) =>
                    db.query("CREATE item:a SET n = 1; CREATE item:b SET n = 2"),
                );
                const items = yield* SurrealClient.request((db) => db.select(new Table("item")), {
                    schema: Schema.Array(Item),
                });
                const streamed = yield* SurrealClient.stream((db) =>
                    db.select(new Table("item")).rows(),
                ).pipe(Stream.runCount);
                yield* SurrealClient.withTransaction(
                    SurrealClient.request((db) => db.query("CREATE item:c SET n = 3")),
                );
                const committed = yield* SurrealClient.request((db) =>
                    db.query("RETURN count(SELECT * FROM item)"),
                );
                return [items, streamed, committed] as const;
            }).pipe(Effect.provide(Embedded)),
        );

        expect(items.map((item) => item.n).sort()).toEqual([1, 2]);
        expect(streamed).toBeGreaterThan(0);
        expect(committed).toEqual([3]);
    });

    test("a server error is reason ServerError", async () => {
        const exit = await Effect.runPromiseExit(
            SurrealClient.request((db) => db.query("THROW 'nope'")).pipe(Effect.provide(Embedded)),
        );

        expect(outcome(exit)).toBe("ServerError");
    });
});

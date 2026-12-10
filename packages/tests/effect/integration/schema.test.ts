import { describe, expect, test } from "bun:test";
import { SurrealClient } from "@surrealdb/effect";
import * as SurrealSchema from "@surrealdb/effect/schema";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Decimal, Duration } from "surrealdb";
import { outcome, runWith } from "../helpers";

const Event = Schema.Struct({
    id: SurrealSchema.RecordIdOf("event"),
    at: SurrealSchema.DateTime,
    lasts: SurrealSchema.Duration,
    ref: SurrealSchema.Uuid,
    price: SurrealSchema.Decimal,
});

const seed = SurrealClient.request((db) =>
    db.query(
        "CREATE event:launch SET at = d'2026-11-30T12:00:00.123456789Z', lasts = 1h30m, ref = rand::uuid::v7(), price = 19.99dec",
    ),
);

describe("@surrealdb/effect/schema", () => {
    test("decodes the values SurrealDB answers with, without losing precision", async () => {
        const [event] = await runWith(
            Effect.gen(function* () {
                yield* seed;
                return yield* SurrealClient.request(
                    (db) => db.query("SELECT * FROM event:launch"),
                    {
                        schema: Schema.Tuple([Schema.Array(Event)]),
                    },
                ).pipe(Effect.map(([rows]) => rows));
            }),
        );

        expect(event?.id.table.name).toBe("event");
        expect(event?.at.toISOString()).toBe("2026-11-30T12:00:00.123456789Z");
        expect(event?.lasts.toString()).toBe(new Duration("1h30m").toString());
        expect(event?.price).toBeInstanceOf(Decimal);
        expect(event?.price.toString()).toBe("19.99");
    });

    test("RecordIdOf refuses a record id of another table", async () => {
        const exit = await runWith(
            Effect.gen(function* () {
                yield* seed;
                return yield* SurrealClient.request((db) => db.query("RETURN event:launch.id"), {
                    schema: Schema.Tuple([SurrealSchema.RecordIdOf("person")]),
                }).pipe(Effect.exit);
            }),
        );

        expect(outcome(exit)).toBe("DecodeError");
    });
});

import { describe, expect, test } from "bun:test";
import { SurrealClient } from "@surrealdb/effect";
import * as SurrealSchema from "@surrealdb/effect/schema";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { Table } from "surrealdb";
import { has3x, outcome, runWith } from "../helpers";

// SurrealDB 3.0 and later report the kind of an error; 2.x reports most errors as Internal
const is3x = await has3x();

const person = new Table("person");

const Person = Schema.Struct({
    id: SurrealSchema.RecordId,
    name: Schema.String,
    age: Schema.Number,
});

const seed = SurrealClient.request((db) =>
    db.query(
        "CREATE person:ada SET name = 'Ada', age = 36; CREATE person:bob SET name = 'Bob', age = 41;",
    ),
);

describe("request", () => {
    test("answers what the server answered, decoded by a schema", async () => {
        const people = await runWith(
            Effect.gen(function* () {
                yield* seed;
                return yield* SurrealClient.request((db) => db.select(person), {
                    schema: Schema.Array(Person),
                });
            }),
        );

        expect(people.map((p) => p.name).sort()).toEqual(["Ada", "Bob"]);
    });

    test("without a schema the answer is unknown, and arrives as the server sent it", async () => {
        const answer: unknown = await runWith(SurrealClient.request((db) => db.query("RETURN 7")));

        expect(answer).toEqual([7]);
    });

    test("an answer which does not match the schema fails with reason DecodeError", async () => {
        const exit = await runWith(
            Effect.gen(function* () {
                yield* seed;
                return yield* SurrealClient.request((db) => db.select(person), {
                    schema: Schema.Array(Schema.Struct({ name: Schema.Number })),
                }).pipe(Effect.exit);
            }),
        );

        expect(outcome(exit)).toBe("DecodeError");
    });

    test("a run() whose answer fails its returns() schema is reason DecodeError", async () => {
        // A Standard Schema, as 2.x's builders take
        const aString = {
            "~standard": {
                version: 1 as const,
                vendor: "test",
                validate: (value: unknown) =>
                    typeof value === "string"
                        ? { value }
                        : { issues: [{ message: "Expected a string" }] },
            },
        };

        const exit = await runWith(
            SurrealClient.request((db) => db.run("string::len", ["abc"]).returns(aString)).pipe(
                Effect.exit,
            ),
        );

        expect(outcome(exit)).toBe("DecodeError");
    });

    test("a server error is reason ServerError, with its kind", async () => {
        const error = await runWith(
            SurrealClient.request((db) => db.query("THROW 'nope'")).pipe(Effect.flip),
        );

        expect(error.reason._tag).toBe("ServerError");
        expect(error.reason._tag === "ServerError" && error.reason.kind).toBe(
            is3x ? "Thrown" : "Internal",
        );
        expect(error.isRetryable).toBe(false);
    });

    test("each call runs in a span named after its operation, or as asked", async () => {
        const spans: string[] = [];

        await runWith(
            Effect.gen(function* () {
                const base = yield* Tracer.Tracer;
                const tracer = Tracer.make({
                    span: (options) => {
                        spans.push(options.name);
                        return base.span(options);
                    },
                });

                yield* seed;
                yield* Effect.gen(function* () {
                    yield* SurrealClient.request((db) => db.select(person));
                    yield* SurrealClient.request((db) => db.query("RETURN 1"), {
                        span: "app.ping",
                    });
                }).pipe(Effect.withTracer(tracer));
            }),
        );

        expect(spans).toContain("surrealdb.select");
        expect(spans).toContain("app.ping");
    });

    test("Effect.retry makes and sends the call again", async () => {
        let made = 0;

        await runWith(
            SurrealClient.request((db) => {
                made++;
                return db.query("THROW 'again'");
            }).pipe(Effect.retry({ times: 2 }), Effect.exit),
        );

        expect(made).toBe(3);
    });

    test("Effect.timeout abandons a slow query", async () => {
        const started = performance.now();
        const exit = await runWith(
            SurrealClient.request((db) => db.query("SLEEP 3s")).pipe(
                Effect.timeout("200 millis"),
                Effect.exit,
            ),
        );

        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
            const error = Cause.findErrorOption(exit.cause);
            expect(error._tag === "Some" && Cause.isTimeoutError(error.value)).toBe(true);
        }
        expect(performance.now() - started).toBeLessThan(1500);
    });

    test("a builder's requestTimeout is reason TimeoutError", async () => {
        const exit = await runWith(
            SurrealClient.request((db) => db.query("SLEEP 2s").requestTimeout(100)).pipe(
                Effect.exit,
            ),
        );

        expect(outcome(exit)).toBe("TimeoutError");
    });
});

describe("stream", () => {
    test("delivers streamed rows, decoded by a schema", async () => {
        const rows = await runWith(
            Effect.gen(function* () {
                yield* seed;
                return yield* SurrealClient.stream((db) => db.select(person).rows(), {
                    schema: Person,
                }).pipe(Stream.runCollect);
            }),
        );

        expect([...rows].map((p) => p.age).sort()).toEqual([36, 41]);
    });

    test("leaving early abandons the query", async () => {
        const first = await runWith(
            Effect.gen(function* () {
                yield* seed;
                return yield* SurrealClient.stream((db) => db.select(person).rows()).pipe(
                    Stream.take(1),
                    Stream.runCollect,
                );
            }),
        );

        expect([...first]).toHaveLength(1);
    });
});

describe("connectionRequest", () => {
    test("calls the connection itself", async () => {
        const version = await runWith(SurrealClient.connectionRequest((db) => db.version()));

        expect(version.version).toStartWith("surrealdb-");
    });
});

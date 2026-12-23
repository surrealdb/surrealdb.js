/**
 * Ruling 2 of the second review, for each operation 2.2.2 gave a `requestTimeout()` of its own:
 * `Surreal.withRequestTimeout(limit)` piped to `auth`, `create`, `delete`, `insert`, `relate`,
 * `run`, `select`, `update` and `upsert` replaces the configured limit for that call. Behaviour
 * under the clock, so a run-time test on the scripted transport under the test clock, with the
 * limit applied by the client and by the transport.
 */
import { describe, expect, test } from "bun:test";
import { RecordId, Table } from "@surrealdb/sqon";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import * as TestTransport from "../../../../sdk/src/testing/TestTransport.ts";

const script: TestTransport.Script = {
    run: () => Effect.succeed(1),
    query: () => Effect.succeed([{ status: "OK", time: "1ms", result: [] }]),
};

/** The client with a limit of one second, applied by the client or by the transport. */
const layers = {
    client: Surreal.layer({ requestTimeout: "1 second" }).pipe(
        Layer.provideMerge(TestTransport.layer({ script })),
    ),
    transport: Surreal.layer().pipe(
        Layer.provideMerge(TestTransport.layer({ script, requestTimeout: "1 second" })),
    ),
} as const;

type Db = Surreal["Service"];

const person = new Table("person");
const ada = new RecordId("person", "ada");
const bob = new RecordId("person", "bob");

/** Each operation with a `requestTimeout` row, called once. */
const operations = {
    auth: (db: Db) => db.auth(),
    create: (db: Db) => db.create(ada, { content: { name: "Ada" } }),
    delete: (db: Db) => db.delete(ada),
    insert: (db: Db) => db.insert(person, { content: [{ name: "Ada" }] }),
    relate: (db: Db) => db.relate(ada, new Table("knows"), bob),
    run: (db: Db) => db.run("fn::slow", [1]),
    select: (db: Db) => db.select(ada),
    update: (db: Db) => db.update(ada, { merge: { name: "Ada" } }),
    upsert: (db: Db) => db.upsert(ada, { content: { name: "Ada" } }),
} as const;

type Operation = keyof typeof operations;

/**
 * Runs the operation under `withRequestTimeout(limit)` against a server that answers each call
 * after five seconds, moves the clock by `advance`, and gives the tag of how it ended and how
 * many calls reached the transport.
 */
const run = (
    by: keyof typeof layers,
    name: Operation,
    limit: Duration.Input,
    advance: Duration.Input,
) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const controls = yield* TestTransport.TestTransport;
                yield* controls.inject(TestTransport.Fault.delay("5 seconds"), { times: 1 });
                const call: Effect.Effect<unknown, unknown> = operations[name](db);
                const fiber = yield* Effect.forkChild(
                    Effect.exit(call.pipe(Surreal.withRequestTimeout(limit))),
                );
                yield* TestClock.adjust(advance);
                const exit = yield* Fiber.join(fiber);
                return { outcome: outcome(exit), sent: (yield* controls.received).length };
            }),
        ).pipe(Effect.provide(Layer.merge(layers[by], TestClock.layer()))),
    );

/** The tag of the failure, or `ok`. */
const outcome = (exit: Exit.Exit<unknown, unknown>): string => {
    if (Exit.isSuccess(exit)) return "ok";
    const found = Exit.findErrorOption(exit);
    return found._tag === "None" ? "no error" : String(Reflect.get(Object(found.value), "_tag"));
};

const names = Object.keys(operations).filter((name): name is Operation => name in operations);

for (const by of ["client", "transport"] as const) {
    describe(`withRequestTimeout on each operation, the limit applied by the ${by}`, () => {
        test.each(names)("%s: a longer limit lets the slow call answer", async (name) => {
            const { outcome, sent } = await run(by, name, "10 seconds", "6 seconds");
            expect(outcome).toBe("ok");
            expect(sent).toBe(1);
        });

        test.each(names)("%s: a shorter limit fails it", async (name) => {
            const { outcome, sent } = await run(by, name, "100 millis", "500 millis");
            expect(sent).toBe(1);
            expect(outcome).toBe("SurrealTimeoutError");
        });
    });
}

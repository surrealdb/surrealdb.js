/**
 * Ported from 2.x `integration/query/live.test.ts`, over every target with `Capability.Live`.
 * `live` registers a `LIVE SELECT` of a table and gives its events as a stream; `liveOf` attaches
 * to a query that already exists, by its `LiveQueryId`. Each event names its action, its record
 * and its value. Leaving the scope kills the query. What 3.0 does not have is recorded on the
 * file's row of `v3/PARITY.md`.
 */
import { expect } from "bun:test";
import { LiveQueryId, RecordId, Surreal, Uuid } from "@surrealdb/effect";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";
import { run, suite } from "../../harness.ts";
import { killedOnRemove } from "../../server-version.ts";
import { insertMockRecords, personTable } from "../fixtures.ts";

const three = new RecordId("person", 3);

/** The first `count` events of a stream. */
const take = <A, E, R>(events: Stream.Stream<A, E, R>, count: number) =>
    Effect.map(Stream.runCollect(Stream.take(events, count)), (chunk) => [...chunk]);

run(
    suite({
        name: "live() / liveOf()",
        needs: ["live"],
        tests: [
            {
                name: "removing the subscribed table delivers KILLED and ends the subscription",
                server: killedOnRemove,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* insertMockRecords;
                    const handle = yield* db.live(personTable);
                    yield* db.query("REMOVE TABLE person");
                    // The server kills the query: its stream ends with the reason, and no event.
                    const exit = yield* Effect.exit(
                        Stream.runCollect(handle.events).pipe(Effect.timeout("5 seconds")),
                    );
                    expect(Exit.isFailure(exit)).toBe(true);
                    const found = Exit.isFailure(exit)
                        ? Cause.findErrorOption(exit.cause)
                        : undefined;
                    expect(found?._tag === "Some" ? found.value : undefined).toMatchObject({
                        _tag: "SurrealLiveClosedError",
                        reason: "killed",
                    });
                }),
            },
            {
                name: "subscription properties: the query's id is a UUID",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* insertMockRecords;
                    const handle = yield* db.live(personTable);
                    const id = yield* handle.id.current;
                    expect(() => new Uuid(id)).not.toThrow();
                }),
            },
            {
                name: "create action",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* insertMockRecords;
                    const handle = yield* db.live(personTable);
                    yield* db.create(three, { content: { firstname: "John", lastname: "Doe" } });
                    expect(yield* take(handle.events, 1)).toStrictEqual([
                        {
                            action: "CREATE",
                            id: three,
                            value: { id: three, firstname: "John", lastname: "Doe" },
                        },
                    ]);
                }),
            },
            {
                name: "update action",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* insertMockRecords;
                    yield* db.create(three, { content: { firstname: "John", lastname: "Doe" } });
                    const handle = yield* db.live(personTable);
                    yield* db.update(three, {
                        content: { firstname: "John", lastname: "Doe", age: 20 },
                    });
                    expect(yield* take(handle.events, 1)).toStrictEqual([
                        {
                            action: "UPDATE",
                            id: three,
                            value: { id: three, firstname: "John", lastname: "Doe", age: 20 },
                        },
                    ]);
                }),
            },
            {
                name: "delete action",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* insertMockRecords;
                    yield* db.create(three, {
                        content: { firstname: "John", lastname: "Doe", age: 20 },
                    });
                    const handle = yield* db.live(personTable);
                    yield* db.delete(three);
                    expect(yield* take(handle.events, 1)).toStrictEqual([
                        {
                            action: "DELETE",
                            id: three,
                            value: { id: three, firstname: "John", lastname: "Doe", age: 20 },
                        },
                    ]);
                }),
            },
            {
                name: "unmanaged create action, through liveOf",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* insertMockRecords;
                    const [uuid] = yield* db.query("LIVE SELECT * FROM person");
                    expect(uuid).toBeInstanceOf(Uuid);
                    const handle = yield* db.liveOf(LiveQueryId(String(uuid)));
                    const four = new RecordId("person", 4);
                    yield* db.create(four, { content: { firstname: "John", lastname: "Doe" } });
                    expect(yield* take(handle.events, 1)).toStrictEqual([
                        {
                            action: "CREATE",
                            id: four,
                            value: { id: four, firstname: "John", lastname: "Doe" },
                        },
                    ]);
                }),
            },
            {
                name: "iterable: events come in the order of the writes",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* insertMockRecords;
                    const handle = yield* db.live(personTable);
                    const five = new RecordId("person", 5);
                    yield* db.create(five, { content: { firstname: "John", lastname: "Doe" } });
                    yield* db.update(five, { content: { firstname: "Mary" } });
                    yield* db.delete(five);
                    const events = yield* take(handle.events, 3);
                    expect(events.map((event) => event.action)).toStrictEqual([
                        "CREATE",
                        "UPDATE",
                        "DELETE",
                    ]);
                }),
            },
        ],
    }),
);

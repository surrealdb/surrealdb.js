/**
 * Run-time tests of `live` and `liveOf` (decisions 13 and 21). That a live query needs
 * `Capability.Live`, takes a branded id and has a decode error only with a decoder is proved by
 * types in `typecheck/client/live.ts` and `v3/target`. These tests cover what a type cannot: what
 * is sent, the buffer and its three policies, the end after what is buffered, the restart with
 * its gap, and the one `KILL` from the scope, with its limit. The defects of 2.2.2 they fix have
 * their own tests, in `live-defects.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { RecordId, Uuid } from "@surrealdb/sqon";
import { Deferred, Effect, Exit, Fiber, Layer, Schema, Scope, Stream } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { LiveQueryId } from "../../../../sdk/src/Brand.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import {
    SurrealDecodeError,
    SurrealEncodeError,
    SurrealLiveClosedError,
    SurrealUsageError,
} from "../../../../sdk/src/errors.ts";
import { connection } from "../../../../sdk/src/transport/Transport.ts";
import { closed, created, drain, isLive, person, setup, thenEnd, uuids } from "./live-fakes.ts";
import { capturedLogs, failed, failureOf, ok, scriptedLive } from "./tx-live-fakes.ts";

describe("decision 13: live registers the query, then buffers and delivers its events", () => {
    test("one LIVE SELECT, on the session, with the table as a binding, answered with the id", async () => {
        const { transport, live, session, operations, provide } = setup([
            thenEnd([], closed("killed")),
        ]);
        const id = await Effect.runPromise(
            provide(Effect.flatMap(operations.live(person), (handle) => handle.id.current)),
        );
        expect(id).toBe(LiveQueryId(uuids[0]?.toString() ?? ""));
        expect(transport.calls.filter(isLive)).toHaveLength(1);
        const [call] = transport.calls;
        expect(call?.session).toBe(session);
        expect(call?.params).toStrictEqual(["LIVE SELECT * FROM $bind__0", { bind__0: person }]);
        expect(live.subscribed).toStrictEqual([id]);
    });

    test("a record is watched through its table, for its one id", async () => {
        const { transport, operations, provide } = setup([thenEnd([], closed("killed"))]);
        const record = new RecordId("person", 1);
        await Effect.runPromise(provide(operations.live(record)));
        expect(transport.calls[0]?.params).toStrictEqual([
            "LIVE SELECT * FROM $bind__0 WHERE id = $bind__1",
            { bind__0: record.table, bind__1: record },
        ]);
    });

    test("an event's value is decoded, and a value that does not fit fails the stream after what came before", async () => {
        const { operations, provide } = setup([
            thenEnd(
                [
                    created(1),
                    { action: "UPDATE", record: new RecordId("person", 2), value: { n: "two" } },
                ],
                "open",
            ),
        ]);
        const { seen, end } = await Effect.runPromise(
            provide(
                Effect.flatMap(
                    operations.live(person, { decoder: Schema.Struct({ n: Schema.Number }) }),
                    (handle) => drain(handle.events),
                ),
            ),
        );
        expect(seen).toStrictEqual([
            { action: "CREATE", id: new RecordId("person", 1), value: { n: 1 } },
        ]);
        expect(end).toBeInstanceOf(SurrealDecodeError);
    });
});

describe("decision 13: a full buffer ends the stream, or drops as the caller chose", () => {
    const five = [created(1), created(2), created(3), created(4), created(5)];

    test("under fail, the default, a full buffer ends the stream with overflow after what it holds", async () => {
        const { operations, provide, kills } = setup([thenEnd(five, "open")]);
        const { seen, end } = await Effect.runPromise(
            provide(
                Effect.gen(function* () {
                    const handle = yield* operations.live(person, {
                        buffer: { capacity: 2, strategy: "fail" },
                    });
                    for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow;
                    return yield* drain(handle.events);
                }),
            ),
        );
        expect(seen.map((event) => (event.action === "GAP" ? -1 : event.id.id))).toStrictEqual([
            1, 2,
        ]);
        expect(end).toStrictEqual(closed("overflow"));
        // The server still holds the query, so leaving the scope kills it.
        expect(kills()).toHaveLength(1);
    });

    test("under sliding the oldest go, and under dropping the newest", async () => {
        const read = (strategy: "sliding" | "dropping") => {
            const { operations, provide } = setup([thenEnd(five, closed("killed"))]);
            return Effect.runPromise(
                provide(
                    Effect.gen(function* () {
                        const handle = yield* operations.live(person, {
                            buffer: { capacity: 2, strategy },
                        });
                        for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow;
                        const { seen, end } = yield* drain(handle.events);
                        return {
                            ids: seen.map((event) => (event.action === "GAP" ? -1 : event.id.id)),
                            end,
                        };
                    }),
                ),
            );
        };
        expect(await read("sliding")).toStrictEqual({ ids: [4, 5], end: closed("killed") });
        expect(await read("dropping")).toStrictEqual({ ids: [1, 2], end: closed("killed") });
    });

    test("a buffer that cannot hold an event is a mistake in the program", async () => {
        const { operations, provide, transport } = setup([]);
        const exit = await Effect.runPromise(
            Effect.exit(
                provide(operations.live(person, { buffer: { capacity: 0, strategy: "fail" } })),
            ),
        );
        expect(Exit.hasDies(exit)).toBe(true);
        expect(transport.calls).toHaveLength(0);
    });
});

describe("decision 13: after a reconnect, the stream ends or the query is registered again", () => {
    test("without restart the stream ends with disconnected after what is buffered, and nothing is killed", async () => {
        const { operations, provide, kills, transport } = setup([
            thenEnd([created(1)], closed("disconnected")),
        ]);
        const { seen, end } = await Effect.runPromise(
            provide(Effect.flatMap(operations.live(person), (handle) => drain(handle.events))),
        );
        expect(seen).toHaveLength(1);
        expect(end).toStrictEqual(closed("disconnected"));
        expect(transport.calls.filter(isLive)).toHaveLength(1);
        expect(kills()).toHaveLength(0);
    });

    test("with restart the query is registered again, its id changes, and a GAP marks the loss", async () => {
        const { operations, provide, kills, live } = setup([
            thenEnd([created(1), created(2)], closed("disconnected")),
            thenEnd([created(3)], "open"),
        ]);
        const { actions, ids } = await Effect.runPromise(
            provide(
                Effect.gen(function* () {
                    const handle = yield* operations.live(person, { restart: true });
                    const events = yield* Stream.runCollect(Stream.take(handle.events, 4));
                    return {
                        actions: events.map((event) =>
                            event.action === "GAP" ? "GAP" : event.id.id,
                        ),
                        ids: yield* handle.id.current,
                    };
                }),
            ),
        );
        expect(actions).toStrictEqual([1, 2, "GAP", 3]);
        const second = LiveQueryId(uuids[1]?.toString() ?? "");
        expect(ids).toBe(second);
        expect(live.subscribed).toStrictEqual([LiveQueryId(uuids[0]?.toString() ?? ""), second]);
        // Only the query the server holds now is killed.
        expect(kills()).toHaveLength(1);
        expect(kills()[0]?.params[1]).toStrictEqual({ bind__0: uuids[1] });
    });

    test("a registration again that fails ends the stream with restart-failed, and nothing is killed", async () => {
        const refused = failed("NotAllowed", undefined);
        const { operations, provide, kills } = setup(
            [thenEnd([created(1)], closed("disconnected"))],
            {
                register: (attempt) => Effect.succeed(attempt === 1 ? [ok(uuids[0])] : [refused]),
            },
        );
        const { seen, end } = await Effect.runPromise(
            provide(
                Effect.flatMap(operations.live(person, { restart: true }), (handle) =>
                    drain(handle.events),
                ),
            ),
        );
        expect(seen).toHaveLength(1);
        expect(end instanceof SurrealLiveClosedError && end.reason).toBe("restart-failed");
        expect(kills()).toHaveLength(0);
    });
});

describe("decision 21: leaving the scope sends one KILL, with a time limit", () => {
    test("leaving the scope kills the query by its id, sent as a UUID binding, and ends its stream", async () => {
        const { operations, kills, live } = setup([thenEnd([created(1)], "open")]);
        const { end } = await Effect.runPromise(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const handle = yield* Scope.provide(scope)(operations.live(person)).pipe(
                    Effect.provide(Layer.succeed(Capability.Live, live.shape)),
                );
                const reader = yield* Effect.forkChild(drain(handle.events));
                for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow;
                yield* Scope.close(scope, Exit.void);
                return yield* Fiber.join(reader);
            }),
        );
        expect(kills()).toHaveLength(1);
        expect(kills()[0]?.params).toStrictEqual(["KILL $bind__0", { bind__0: uuids[0] }]);
        // What was buffered came first; then the end.
        expect(end).toStrictEqual(closed("killed"));
    });

    test("a KILL that does not answer is given up after its limit, under a test clock", async () => {
        const logs = capturedLogs();
        const { operations, live, kills } = setup([thenEnd([], "open")], {
            kill: () => Effect.never,
        });
        const exit = await Effect.runPromise(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(
                    Effect.scoped(operations.live(person)).pipe(
                        Effect.provide(Layer.succeed(Capability.Live, live.shape)),
                    ),
                );
                while (kills().length === 0) yield* Effect.yieldNow;
                yield* TestClock.adjust("4999 millis");
                expect(fiber.pollUnsafe()).toBeUndefined();
                yield* TestClock.adjust("1 millis");
                return yield* Fiber.await(fiber);
            }).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), logs.layer))),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(kills()).toHaveLength(1);
        expect(logs.lines.map((line) => String(line.message))).toStrictEqual([
            "surrealdb: kill timed out, and is not tried again",
        ]);
    });

    test("a KILL the server refuses with a transaction conflict is sent again, a bounded number of times", async () => {
        const conflict = failed("Query", "TransactionConflict", "Transaction conflict");
        const leave = async (answers: (attempt: number) => unknown) => {
            let attempt = 0;
            const { operations, provide, kills } = setup([thenEnd([], "open")], {
                kill: () => {
                    attempt += 1;
                    return Effect.succeed([answers(attempt)]);
                },
            });
            await Effect.runPromise(provide(operations.live(person)));
            return kills();
        };
        // Refused once, then killed: two `KILL`s of the one query.
        const twice = await leave((attempt) => (attempt === 1 ? conflict : ok(null)));
        expect(twice).toHaveLength(2);
        expect(twice[1]?.params).toStrictEqual(["KILL $bind__0", { bind__0: uuids[0] }]);
        // Refused every time: at most three.
        expect(await leave(() => conflict)).toHaveLength(3);
        // Refused for another reason: once.
        expect(await leave(() => failed("Query", "NotExecuted"))).toHaveLength(1);
    });

    test("registration is not interrupted half-way: a caller interrupted meanwhile has the query killed when it is answered", async () => {
        const gate = Effect.runSync(Deferred.make<void>());
        const { operations, live, kills } = setup([thenEnd([], "open")], {
            register: () => Effect.as(Deferred.await(gate), [ok(uuids[0])]),
        });
        await Effect.runPromise(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(
                    Effect.scoped(Effect.andThen(operations.live(person), Effect.never)).pipe(
                        Effect.provide(Layer.succeed(Capability.Live, live.shape)),
                    ),
                );
                for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow;
                const interrupted = yield* Effect.forkChild(Fiber.interrupt(fiber));
                for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow;
                expect(kills()).toHaveLength(0);
                yield* Deferred.succeed(gate, undefined);
                yield* Fiber.join(interrupted);
            }),
        );
        expect(kills()).toHaveLength(1);
        expect(kills()[0]?.params[1]).toStrictEqual({ bind__0: uuids[0] });
    });
});

describe("liveOf attaches to a query that exists, and is never restarted", () => {
    const existing = LiveQueryId("018f0f4e-0000-7000-8000-0000000000aa");

    test("nothing is registered; its notifications are read and it is killed when the scope closes", async () => {
        const { operations, provide, transport, live, kills } = setup([
            thenEnd([created(7)], "open"),
        ]);
        const ids = await Effect.runPromise(
            provide(
                Effect.flatMap(operations.liveOf(existing), (handle) =>
                    Effect.map(Stream.runCollect(Stream.take(handle.events, 1)), (events) =>
                        events.map((event) => (event.action === "GAP" ? -1 : event.id.id)),
                    ),
                ),
            ),
        );
        expect(ids).toStrictEqual([7]);
        expect(transport.calls.filter(isLive)).toHaveLength(0);
        expect(live.subscribed).toStrictEqual([existing]);
        expect(kills()).toHaveLength(1);
        expect(kills()[0]?.params[1]).toStrictEqual({ bind__0: new Uuid(existing) });
    });

    test("after a reconnect it ends with disconnected, and is not registered again", async () => {
        const { operations, provide, transport } = setup([thenEnd([], closed("disconnected"))]);
        const { end } = await Effect.runPromise(
            provide(Effect.flatMap(operations.liveOf(existing), (handle) => drain(handle.events))),
        );
        expect(end).toStrictEqual(closed("disconnected"));
        expect(transport.calls.filter(isLive)).toHaveLength(0);
    });

    test("an id that is no UUID names no query, and is refused before anything is sent", async () => {
        const { operations, provide, transport } = setup([]);
        const exit = await Effect.runPromise(
            Effect.exit(provide(operations.liveOf(LiveQueryId("person:1")))),
        );
        expect(failureOf(exit)).toBeInstanceOf(SurrealEncodeError);
        expect(transport.calls).toHaveLength(0);
    });
});

describe("decision 30: a live capability of another connection is refused before anything is sent", () => {
    test("live and liveOf fail with other-connection, and nothing is registered or read", async () => {
        const { operations, transport } = setup([]);
        const foreign = scriptedLive(connection(), () => Stream.never);
        const run = <A, E>(effect: Effect.Effect<A, E, Capability.Live | Scope.Scope>) =>
            Effect.runPromise(
                Effect.exit(
                    Effect.scoped(
                        Effect.provide(effect, Layer.succeed(Capability.Live, foreign.shape)),
                    ),
                ),
            );
        const usage = new SurrealUsageError({ reason: "other-connection" });
        expect(failureOf(await run(operations.live(person)))).toStrictEqual(usage);
        expect(
            failureOf(await run(operations.liveOf(LiveQueryId(uuids[0]?.toString() ?? "")))),
        ).toStrictEqual(usage);
        expect(transport.calls).toHaveLength(0);
        expect(foreign.subscribed).toHaveLength(0);
    });
});

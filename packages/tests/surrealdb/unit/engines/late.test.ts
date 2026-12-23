/**
 * Ruling 17: what an embedded engine answers after its caller stopped waiting is undone, as the
 * WebSocket transport undoes it. A `begin` answered late is cancelled, a session attached late
 * is detached, and a live registration answered late is killed, each by one new call; a call
 * that made nothing, or a late refusal, is followed by nothing. Driven by a scripted engine that
 * holds its answer to the first call of a method until the test lets it go.
 */
import { describe, expect, test } from "bun:test";
import { type SessionId, SurrealTimeoutError, Uuid } from "@surrealdb/effect";
import { CborCodec } from "@surrealdb/sqon";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { type NativeEngine, shapesOf } from "../../../../node/src-ts/embedded/engine.ts";
import { killLate } from "../../../../sdk/src/Live.ts";
import { capturedLogs } from "../client/tx-live-fakes.ts";

const codec = new CborCodec({});

type Request = Readonly<Record<string, unknown>>;

/**
 * An engine that holds its answer to the first call of `held` until `release` gives it, never
 * answers a call of `silent`, and answers every other call at once with what `other` gives for
 * it, `null` by default. `seen` is every request it was handed, and `abandoned` counts the silent
 * calls whose wait was given up.
 */
const holding = (
    held: string,
    silent?: string,
    other: (request: Request) => unknown = () => null,
) =>
    Effect.gen(function* () {
        const seen: Array<Request> = [];
        const release = yield* Deferred.make<unknown>();
        const counts = { abandoned: 0 };
        let holding = true;
        const native: NativeEngine = {
            version: "surrealdb-4.0.0",
            execute: (payload) =>
                Effect.suspend(() => {
                    const request = codec.decode<Request>(payload);
                    seen.push(request);
                    if (request.method === silent) {
                        return Effect.onInterrupt(Effect.never, () =>
                            Effect.sync(() => {
                                counts.abandoned += 1;
                            }),
                        );
                    }
                    if (holding && request.method === held) {
                        holding = false;
                        return Effect.map(Deferred.await(release), (answer) =>
                            codec.encode(answer),
                        );
                    }
                    return Effect.succeed(codec.encode(other(request)));
                }),
            queryStream: () => Effect.never,
            notification: Effect.never,
            import: () => Effect.void,
            export: () => Effect.succeed(""),
        };
        const scope = yield* Scope.make();
        const shapes = yield* Scope.provide(shapesOf(native), scope);
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        return { shapes, seen, release, counts, close: Scope.close(scope, Exit.void) };
    });

/** Lets forked work run: a late answer, and the call that undoes it. */
const settle = Effect.gen(function* () {
    for (let turn = 0; turn < 64; turn++) yield* Effect.yieldNow;
});

const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
    Effect.runPromise(Effect.scoped(program));

const timedOut = (exit: Exit.Exit<unknown, unknown>): boolean => {
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" && found.value instanceof SurrealTimeoutError;
};

/** The requests after the held one, without the ids the transport gave them. */
const after = (seen: ReadonlyArray<Request>) => seen.slice(1).map(({ id: _id, ...rest }) => rest);

describe("ruling 17: an embedded engine undoes what it answered after the deadline", () => {
    test("a `begin` answered late is cancelled, once, on its session", async () => {
        const session = new Uuid(Uuid.v4().toString());
        // type assertion: a test names the session the engine was given, as `attach` made it.
        const sessionId = session.toString() as SessionId;
        const transaction = new Uuid(Uuid.v4().toString());
        const { exit, seen } = await run(
            Effect.gen(function* () {
                const engine = yield* holding("begin");
                const exit = yield* Effect.exit(
                    engine.shapes.transactions.begin(sessionId, { timeout: "20 millis" }),
                );
                yield* Deferred.succeed(engine.release, transaction);
                yield* settle;
                return { exit, seen: engine.seen };
            }),
        );
        expect(timedOut(exit)).toBe(true);
        expect(after(seen)).toStrictEqual([{ method: "cancel", params: [transaction], session }]);
    });

    test("a `begin` answered late with its id as text is cancelled by that id", async () => {
        const transaction = new Uuid(Uuid.v4().toString());
        const seen = await run(
            Effect.gen(function* () {
                const engine = yield* holding("begin");
                yield* Effect.exit(
                    engine.shapes.transactions.begin(undefined, { timeout: "20 millis" }),
                );
                yield* Deferred.succeed(engine.release, transaction.toString());
                yield* settle;
                return engine.seen;
            }),
        );
        expect(after(seen)).toStrictEqual([{ method: "cancel", params: [transaction] }]);
    });

    test("a session attached late is detached, once", async () => {
        const session = new Uuid(Uuid.v4().toString());
        // type assertion: a test names the session it attaches, as the transport would make it.
        const sessionId = session.toString() as SessionId;
        const { exit, seen } = await run(
            Effect.gen(function* () {
                const engine = yield* holding("attach");
                // The engine's own deadline ends the wait: the call's `timeout`, as a client gives it.
                const exit = yield* Effect.exit(
                    engine.shapes.transport.request({
                        method: "attach",
                        params: [],
                        session: sessionId,
                        timeout: "20 millis",
                    }),
                );
                yield* Deferred.succeed(engine.release, null);
                yield* settle;
                return { exit, seen: engine.seen };
            }),
        );
        expect(timedOut(exit)).toBe(true);
        expect(after(seen)).toStrictEqual([{ method: "detach", session }]);
    });

    test("a late registration's KILL the engine refuses with a conflict is handed to it again, a bounded number of times", async () => {
        const live = new Uuid(Uuid.v4().toString());
        const conflict = {
            status: "ERR",
            result: "Transaction conflict",
            time: "",
            kind: "Query",
            details: { kind: "TransactionConflict" },
        };
        const kills = async (refusals: number) =>
            run(
                Effect.gen(function* () {
                    let refused = 0;
                    const engine = yield* holding("query", undefined, () => {
                        refused += 1;
                        return [refused <= refusals ? conflict : { status: "OK", result: null }];
                    });
                    yield* Effect.exit(
                        engine.shapes.transport.request({
                            method: "query",
                            params: ["LIVE SELECT * FROM t"],
                            timeout: "20 millis",
                            compensate: killLate(undefined),
                        }),
                    );
                    yield* Deferred.succeed(engine.release, [
                        { status: "OK", result: live, time: "" },
                    ]);
                    yield* settle;
                    return after(engine.seen);
                }),
            );
        const kill = { method: "query", params: ["KILL $uuid", { uuid: live }] };
        // Refused once, then killed.
        expect(await kills(1)).toStrictEqual([kill, kill]);
        // Refused every time: three in all.
        expect(await kills(10)).toStrictEqual([kill, kill, kill]);
    });

    test("a live registration answered late is killed, once, by the id it answered", async () => {
        const live = new Uuid(Uuid.v4().toString());
        const { exit, seen } = await run(
            Effect.gen(function* () {
                const engine = yield* holding("query");
                const exit = yield* Effect.exit(
                    engine.shapes.transport.request({
                        method: "query",
                        params: ["LIVE SELECT * FROM t"],
                        timeout: "20 millis",
                        compensate: killLate(undefined),
                    }),
                );
                yield* Deferred.succeed(engine.release, [{ status: "OK", result: live, time: "" }]);
                yield* settle;
                return { exit, seen: engine.seen };
            }),
        );
        expect(timedOut(exit)).toBe(true);
        expect(after(seen)).toStrictEqual([
            { method: "query", params: ["KILL $uuid", { uuid: live }] },
        ]);
    });

    test("a caller interrupted while the engine runs its `begin` leaves it cancelled too", async () => {
        const transaction = new Uuid(Uuid.v4().toString());
        const seen = await run(
            Effect.gen(function* () {
                const engine = yield* holding("begin");
                const fiber = yield* Effect.forkChild(engine.shapes.transactions.begin(undefined));
                yield* settle;
                yield* Fiber.interrupt(fiber);
                yield* Deferred.succeed(engine.release, transaction);
                yield* settle;
                return engine.seen;
            }),
        );
        expect(after(seen)).toStrictEqual([{ method: "cancel", params: [transaction] }]);
    });

    test("a call that makes nothing, answered late, is followed by nothing", async () => {
        const seen = await run(
            Effect.gen(function* () {
                const engine = yield* holding("query");
                yield* Effect.exit(
                    engine.shapes.transport.request({
                        method: "query",
                        params: ["SLEEP 1s"],
                        timeout: "20 millis",
                    }),
                );
                yield* Deferred.succeed(engine.release, [{ status: "OK", result: null }]);
                yield* settle;
                return engine.seen;
            }),
        );
        expect(after(seen)).toStrictEqual([]);
    });

    test("a late refusal made nothing, and is followed by nothing", async () => {
        const seen = await run(
            Effect.gen(function* () {
                const engine = yield* holding("begin");
                yield* Effect.exit(
                    engine.shapes.transactions.begin(undefined, { timeout: "20 millis" }),
                );
                yield* Deferred.succeed(engine.release, { error: { code: -32000, message: "no" } });
                yield* settle;
                return engine.seen;
            }),
        );
        expect(after(seen)).toStrictEqual([]);
    });

    test("a late answer that comes after the layer closed is followed by nothing", async () => {
        const transaction = new Uuid(Uuid.v4().toString());
        const { exit, seen } = await run(
            Effect.gen(function* () {
                const engine = yield* holding("begin");
                const begun = yield* Effect.forkChild(
                    Effect.exit(engine.shapes.transactions.begin(undefined)),
                );
                yield* settle;
                yield* engine.close;
                const exit = yield* Fiber.join(begun);
                yield* Deferred.succeed(engine.release, transaction);
                yield* settle;
                return { exit, seen: engine.seen };
            }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(after(seen)).toStrictEqual([]);
    });

    test("an undo the engine never answers is given up at the clean-up limit, and logged", async () => {
        const logs = capturedLogs();
        const transaction = new Uuid(Uuid.v4().toString());
        const result = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const engine = yield* holding("begin", "cancel");
                    const begun = yield* Effect.forkChild(
                        Effect.exit(
                            engine.shapes.transactions.begin(undefined, { timeout: "20 millis" }),
                        ),
                    );
                    yield* settle;
                    yield* TestClock.adjust("20 millis");
                    yield* Fiber.join(begun);
                    yield* Deferred.succeed(engine.release, transaction);
                    yield* settle;
                    const before = engine.counts.abandoned;
                    yield* TestClock.adjust("5 seconds");
                    yield* settle;
                    return { before, after: engine.counts.abandoned, seen: engine.seen };
                }),
            ).pipe(Effect.provide(TestClock.layer()), Effect.provide(logs.layer)),
        );
        expect(after(result.seen)).toStrictEqual([{ method: "cancel", params: [transaction] }]);
        expect({ before: result.before, after: result.after }).toStrictEqual({
            before: 0,
            after: 1,
        });
        expect(logs.lines.map((line) => [line.level, line.message])).toContainEqual([
            "Warn",
            ["surrealdb: cancel of a late answer timed out, and is not tried again"],
        ]);
    });

    test("a call answered in time is not undone", async () => {
        const transaction = new Uuid(Uuid.v4().toString());
        const { answered, seen } = await run(
            Effect.gen(function* () {
                const engine = yield* holding("begin");
                yield* Deferred.succeed(engine.release, transaction);
                const answered = yield* engine.shapes.transactions.begin(undefined, {
                    timeout: "1 second",
                });
                yield* settle;
                return { answered, seen: engine.seen };
            }),
        );
        expect(String(answered)).toBe(transaction.toString());
        expect(after(seen)).toStrictEqual([]);
    });
});

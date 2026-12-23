/**
 * The embedded transport, driven by a scripted engine: no addon, no WebAssembly, no network.
 *
 * What a type cannot prove about it is here: that a refusal is told from a value by its shape,
 * that a call after the layer closed is never handed to the engine, that a streamed query reads
 * one frame from the engine for each frame pulled and closes its stream once, that notifications
 * are staged, bounded and delivered before the end of their stream, and that closing the layer
 * leaves no fiber of it running.
 */
import { describe, expect, test } from "bun:test";
import {
    AccessToken,
    deliveryOf,
    type LiveQueryId,
    RecordId,
    Surreal,
    SurrealCallTerminatedError,
    SurrealConnectionUnavailableError,
    SurrealEncodeError,
    SurrealLiveClosedError,
    SurrealProtocolError,
    SurrealTimeoutError,
    SurrealTransport,
    SurrealUnsupportedFeatureError,
    SurrealUsageError,
    SurrealValidationError,
    Uuid,
} from "@surrealdb/effect";
import { CborCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import fc from "fast-check";
import {
    isRefusal,
    liveBuffer,
    makeRouter,
    type NativeEngine,
    NativeRejection,
    shapesOf,
    unreadQueries,
} from "../../../../node/src-ts/embedded/engine.ts";

const codec = new CborCodec({});

interface Script {
    /** The answer to one decoded request; `reject` makes the engine reject it. */
    readonly answer?: (request: Readonly<Record<string, unknown>>) => unknown;
    readonly version?: string;
}

/** A scripted engine, and what it saw. */
const scripted = (script: Script = {}) =>
    Effect.gen(function* () {
        const seen: Array<Readonly<Record<string, unknown>>> = [];
        const notifications = yield* Queue.unbounded<Uint8Array | null>();
        const counts = { pulls: 0, closes: 0, interrupted: 0, transfers: 0 };
        const native: NativeEngine = {
            version: script.version ?? "surrealdb-4.0.0",
            execute: (payload) =>
                Effect.suspend(() => {
                    const request = codec.decode<Readonly<Record<string, unknown>>>(payload);
                    seen.push(request);
                    const answer = script.answer?.(request) ?? null;
                    return answer === "reject"
                        ? Effect.fail(new NativeRejection({ cause: "closed inside" }))
                        : Effect.succeed(codec.encode(answer));
                }),
            queryStream: () =>
                Effect.succeed({
                    next: Effect.sync(() => {
                        counts.pulls += 1;
                        return codec.encode({ stream: "rows", index: 0, values: [counts.pulls] });
                    }),
                    close: Effect.sync(() => {
                        counts.closes += 1;
                    }),
                }),
            notification: Effect.onInterrupt(Queue.take(notifications), () =>
                Effect.sync(() => {
                    counts.interrupted += 1;
                }),
            ),
            import: () =>
                Effect.sync(() => {
                    counts.transfers += 1;
                }),
            export: () =>
                Effect.sync(() => {
                    counts.transfers += 1;
                    return "";
                }),
        };
        return { native, seen, notifications, counts };
    });

type Scripted = Effect.Success<ReturnType<typeof scripted>>;

/** The shapes of a scripted engine, in a scope the test closes itself. */
const opened = (script?: Script) =>
    Effect.gen(function* () {
        const engine = yield* scripted(script);
        const scope = yield* Scope.make();
        const shapes = yield* Scope.provide(shapesOf(engine.native), scope);
        return { ...engine, shapes, close: Scope.close(scope, Exit.void) };
    });

const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
    Effect.runPromise(Effect.scoped(program));

const notify = (engine: Scripted, id: string, action: string, value: unknown = {}) =>
    Queue.offer(
        engine.notifications,
        codec.encode({ id: new Uuid(id), action, record: new RecordId("t", 1), result: value }),
    );

const liveId = (): string => Uuid.v4().toString();
// type assertion: a test names the live query it made up, as `liveOf` would.
const asLive = (id: string) => id as LiveQueryId;

/** Lets the notification fiber route what was offered. */
const settle = Effect.gen(function* () {
    for (let turn = 0; turn < 32; turn++) yield* Effect.yieldNow;
});

describe("a call to an embedded engine", () => {
    test("is one execute, answered with the engine's value", async () => {
        const result = await run(
            Effect.gen(function* () {
                const engine = yield* opened({ answer: () => "surrealdb-4.0.0" });
                const value = yield* engine.shapes.transport.request({
                    method: "version",
                    params: [],
                });
                return { value, seen: engine.seen };
            }),
        );
        expect(result.value).toBe("surrealdb-4.0.0");
        expect(result.seen).toHaveLength(1);
        expect(result.seen[0]?.method).toBe("version");
    });

    test("an embedded token refusal keeps the decoded server error", async () => {
        const error = {
            code: -32000,
            kind: "NotAllowed",
            message: "refused",
            details: { kind: "Auth", details: { kind: "TokenExpired" } },
            cause: { kind: "Internal", message: "origin" },
        };
        const failure = await run(
            Effect.gen(function* () {
                const engine = yield* scripted({ answer: () => ({ error }) });
                const shapes = yield* shapesOf(engine.native);
                const layer = Surreal.layer().pipe(
                    Layer.provide(Layer.succeed(SurrealTransport, shapes.transport)),
                );
                return yield* Effect.provide(
                    Surreal.use((db) =>
                        Effect.flip(db.authenticate(AccessToken(Redacted.make("synthetic")))),
                    ),
                    layer,
                );
            }),
        );
        expect(failure).toMatchObject({
            _tag: "SurrealAuthenticationError",
            serverError: error,
        });
    });

    test("a refusal is the server's error, an instance of the class the core exports", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const engine = yield* opened({
                    answer: () => ({
                        error: { code: -32000, kind: "Validation", message: "Parse error" },
                    }),
                });
                return yield* Effect.exit(
                    engine.shapes.transport.request({ method: "query", params: ["SELEC 1"] }),
                );
            }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        const error = Exit.findErrorOption(exit);
        expect(error._tag === "Some" && error.value instanceof SurrealValidationError).toBe(true);
    });

    test("a value that holds an `error` field is a value, not a refusal", async () => {
        const record = { id: new RecordId("t", 1), error: { code: 1, message: "m" } };
        const value = await run(
            Effect.gen(function* () {
                const engine = yield* opened({ answer: () => record });
                return yield* engine.shapes.transport.request({ method: "query", params: [] });
            }),
        );
        expect(value).toMatchObject({ error: { code: 1, message: "m" } });
    });

    test("a refusal is an object whose one key is `error`, with a numeric code and a message", () => {
        fc.assert(
            fc.property(fc.anything(), (value) => {
                const refusal = isRefusal(value);
                const shaped =
                    typeof value === "object" &&
                    value !== null &&
                    !Array.isArray(value) &&
                    Object.keys(value).length === 1 &&
                    "error" in value;
                return !refusal || shaped;
            }),
        );
        fc.assert(
            fc.property(
                fc.integer(),
                fc.string(),
                fc.dictionary(fc.string(), fc.anything()),
                (code, message, extra) => {
                    const error = { ...extra, code, message };
                    return (
                        isRefusal({ error }) &&
                        !isRefusal({ error, id: 1 }) &&
                        !isRefusal([{ error }])
                    );
                },
            ),
        );
    });

    test("an engine that rejects a call fails it as written, outcome unknown", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const engine = yield* opened({ answer: () => "reject" });
                return yield* Effect.exit(
                    engine.shapes.transport.request({ method: "query", params: ["CREATE t"] }),
                );
            }),
        );
        const error = Exit.findErrorOption(exit);
        expect(error._tag === "Some" && error.value instanceof SurrealCallTerminatedError).toBe(
            true,
        );
        expect(error._tag === "Some" && deliveryOf(error.value)).toBe("outcome-unknown");
    });

    test("a value the wire cannot carry fails before the engine sees the call", async () => {
        const result = await run(
            Effect.gen(function* () {
                const engine = yield* opened();
                const exit = yield* Effect.exit(
                    engine.shapes.transport.request({ method: "query", params: [Symbol("x")] }),
                );
                return { exit, seen: engine.seen.length };
            }),
        );
        const error = Exit.findErrorOption(result.exit);
        expect(error._tag === "Some" && error.value instanceof SurrealEncodeError).toBe(true);
        expect(result.seen).toBe(0);
    });

    test("after the layer closes, a call fails at once, as never sent, and the engine never sees it", async () => {
        const result = await run(
            Effect.gen(function* () {
                const engine = yield* opened();
                yield* engine.close;
                const exit = yield* Effect.exit(
                    engine.shapes.transport.request({ method: "version", params: [] }),
                );
                const streamed = yield* Effect.exit(
                    Stream.runCollect(
                        engine.shapes.streaming.stream({ method: "query_stream", params: [] }),
                    ),
                );
                const status = yield* engine.shapes.transport.status.current;
                return {
                    exit,
                    streamed,
                    status,
                    seen: engine.seen.length,
                    pulls: engine.counts.pulls,
                };
            }),
        );
        for (const exit of [result.exit, result.streamed]) {
            const error = Exit.findErrorOption(exit);
            expect(
                error._tag === "Some" && error.value instanceof SurrealConnectionUnavailableError,
            ).toBe(true);
            expect(error._tag === "Some" && deliveryOf(error.value)).toBe("never-sent");
        }
        expect(result.seen).toBe(0);
        expect(result.pulls).toBe(0);
        expect(result.status).toBe("closed");
    });

    test("a session's and a transaction's ids travel as UUIDs, and begin needs a 3.0 engine", async () => {
        const txn = Uuid.v4();
        const result = await run(
            Effect.gen(function* () {
                const engine = yield* opened({
                    answer: (request) => (request.method === "begin" ? txn : null),
                });
                const session = yield* engine.shapes.sessions.attach;
                const transaction = yield* engine.shapes.transactions.begin(session);
                yield* engine.shapes.transactions.commit(transaction, session);
                const old = yield* opened({ version: "surrealdb-2.3.0" });
                const refused = yield* Effect.exit(old.shapes.transactions.begin(undefined));
                return {
                    seen: engine.seen,
                    session,
                    transaction,
                    refused,
                    oldSeen: old.seen.length,
                };
            }),
        );
        expect(result.seen.map((request) => request.method)).toEqual(["attach", "begin", "commit"]);
        for (const request of result.seen) {
            expect(request.session).toBeInstanceOf(Uuid);
            expect(String(request.session)).toBe(result.session);
        }
        expect(String(result.transaction)).toBe(txn.toString());
        expect(result.seen[2]?.params).toEqual([txn]);
        const error = Exit.findErrorOption(result.refused);
        expect(error._tag === "Some" && error.value instanceof SurrealUnsupportedFeatureError).toBe(
            true,
        );
        expect(result.oldSeen).toBe(0);
    });

    test("begin answered with text that is no UUID fails as an unexpected answer (F35)", async () => {
        const answers = ["not-a-uuid", 42];
        const exits = await run(
            Effect.forEach(answers, (answer) =>
                Effect.gen(function* () {
                    const engine = yield* opened({
                        answer: (request) => (request.method === "begin" ? answer : null),
                    });
                    return yield* Effect.exit(engine.shapes.transactions.begin(undefined));
                }),
            ),
        );
        for (const exit of exits) {
            // A failure, not a defect: the id is made only from a UUID.
            const error = Exit.findErrorOption(exit);
            expect(error._tag === "Some" && error.value instanceof SurrealProtocolError).toBe(true);
            expect(
                error._tag === "Some" &&
                    error.value._tag === "SurrealProtocolError" &&
                    error.value.reason,
            ).toBe("unexpected-answer");
        }
    });
});

describe("a streamed query of an embedded engine", () => {
    test("reads one frame from the engine for each frame pulled, and closes its stream once", async () => {
        const counts = await run(
            Effect.gen(function* () {
                const engine = yield* opened();
                const frames = yield* Stream.runCollect(
                    Stream.take(
                        engine.shapes.streaming.stream({ method: "query_stream", params: [] }),
                        3,
                    ),
                );
                expect(frames).toHaveLength(3);
                // The close runs in the layer's scope, so that the reader does not wait for it.
                yield* settle;
                return engine.counts;
            }),
        );
        expect(counts.pulls).toBe(3);
        expect(counts.closes).toBe(1);
    });

    test("pulls nothing until it is read", async () => {
        const counts = await run(
            Effect.gen(function* () {
                const engine = yield* opened();
                engine.shapes.streaming.stream({ method: "query_stream", params: [] });
                yield* settle;
                return engine.counts;
            }),
        );
        expect(counts.pulls).toBe(0);
        expect(counts.closes).toBe(0);
    });
});

describe("live notifications of an embedded engine", () => {
    test("notifications that come before the reader are staged and delivered in order", async () => {
        const values = await run(
            Effect.gen(function* () {
                const engine = yield* opened();
                const id = liveId();
                for (let n = 0; n < 3; n++) yield* notify(engine, id, "CREATE", { n });
                yield* settle;
                const got = yield* Stream.runCollect(
                    Stream.take(engine.shapes.live.notifications(asLive(id)), 3),
                );
                return got.map((notification) => notification.value);
            }),
        );
        expect(values).toEqual([{ n: 0 }, { n: 1 }, { n: 2 }]);
    });

    test("500 buffered events followed by a kill are all delivered, then the end", async () => {
        const result = await run(
            Effect.gen(function* () {
                const engine = yield* opened();
                const id = liveId();
                for (let n = 0; n < 500; n++) yield* notify(engine, id, "UPDATE", { n });
                yield* notify(engine, id, "KILLED");
                yield* settle;
                const seen: Array<unknown> = [];
                const exit = yield* Effect.exit(
                    Stream.runForEach(
                        engine.shapes.live.notifications(asLive(id)),
                        (notification) => Effect.sync(() => seen.push(notification.value)),
                    ),
                );
                return { seen, exit };
            }),
        );
        expect(result.seen).toHaveLength(500);
        expect(result.seen.at(-1)).toEqual({ n: 499 });
        const error = Exit.findErrorOption(result.exit);
        expect(error._tag === "Some" && error.value instanceof SurrealLiveClosedError).toBe(true);
        expect(error._tag === "Some" && error.value.reason).toBe("killed");
    });

    test("a full buffer ends the stream with `overflow`, after what it holds", async () => {
        const result = await run(
            Effect.gen(function* () {
                const engine = yield* opened();
                const id = liveId();
                for (let n = 0; n <= liveBuffer; n++) yield* notify(engine, id, "CREATE", { n });
                yield* settle;
                let count = 0;
                const exit = yield* Effect.exit(
                    Stream.runForEach(engine.shapes.live.notifications(asLive(id)), () =>
                        Effect.sync(() => {
                            count += 1;
                        }),
                    ),
                );
                return { count, exit };
            }),
        );
        expect(result.count).toBe(liveBuffer);
        const error = Exit.findErrorOption(result.exit);
        expect(error._tag === "Some" && error.value.reason).toBe("overflow");
    });

    test("too many unread queries let the oldest go, and its reader is told", async () => {
        const result = await run(
            Effect.gen(function* () {
                const engine = yield* opened();
                const ids = Array.from({ length: unreadQueries + 1 }, liveId);
                for (const id of ids) yield* notify(engine, id, "CREATE");
                yield* settle;
                const oldest = yield* Effect.exit(
                    Stream.runCollect(engine.shapes.live.notifications(asLive(ids[0] ?? ""))),
                );
                const newest = yield* Stream.runCollect(
                    Stream.take(engine.shapes.live.notifications(asLive(ids.at(-1) ?? "")), 1),
                );
                return { oldest, newest };
            }),
        );
        const error = Exit.findErrorOption(result.oldest);
        expect(error._tag === "Some" && error.value.reason).toBe("overflow");
        expect(result.newest).toHaveLength(1);
    });

    test("closing the layer ends every live stream with `disconnected`, after what it holds", async () => {
        const result = await run(
            Effect.gen(function* () {
                const engine = yield* opened();
                const id = liveId();
                for (let n = 0; n < 3; n++) yield* notify(engine, id, "DELETE", { n });
                yield* settle;
                yield* engine.close;
                const seen: Array<unknown> = [];
                const exit = yield* Effect.exit(
                    Stream.runForEach(
                        engine.shapes.live.notifications(asLive(id)),
                        (notification) => Effect.sync(() => seen.push(notification.action)),
                    ),
                );
                return { seen, exit, counts: engine.counts };
            }),
        );
        expect(result.seen).toEqual(["DELETE", "DELETE", "DELETE"]);
        const error = Exit.findErrorOption(result.exit);
        expect(error._tag === "Some" && error.value.reason).toBe("disconnected");
    });

    test("an engine that sends no more notifications ends its live streams", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const engine = yield* opened();
                const id = liveId();
                yield* Queue.offer(engine.notifications, null);
                yield* settle;
                return yield* Effect.exit(
                    Stream.runCollect(engine.shapes.live.notifications(asLive(id))),
                );
            }),
        );
        const error = Exit.findErrorOption(exit);
        expect(error._tag === "Some" && error.value.reason).toBe("disconnected");
    });

    test("after the layer closes, no fiber of it is left waiting on the engine", async () => {
        const counts = await run(
            Effect.gen(function* () {
                const engine = yield* opened();
                yield* settle;
                yield* engine.close;
                return engine.counts;
            }),
        );
        expect(counts.interrupted).toBe(1);
    });

    test("a notification that names no query is let go of, and the next is routed", async () => {
        const values = await run(
            Effect.gen(function* () {
                const engine = yield* opened();
                const id = liveId();
                yield* Queue.offer(engine.notifications, codec.encode({ action: "CREATE" }));
                yield* Queue.offer(engine.notifications, new Uint8Array([0xff]));
                yield* notify(engine, id, "CREATE", { n: 1 });
                yield* settle;
                return yield* Stream.runCollect(
                    Stream.take(engine.shapes.live.notifications(asLive(id)), 1),
                );
            }),
        );
        expect(values.map((notification) => notification.value)).toEqual([{ n: 1 }]);
    });
});

describe("the live router of an embedded engine (F20)", () => {
    /** Routes one notification for each of `count` new ids nobody reads, and times it. */
    const routeMany = (router: ReturnType<typeof makeRouter>, count: number) =>
        Effect.gen(function* () {
            const started = performance.now();
            for (let n = 0; n < count; n++) {
                yield* router.route({
                    id: liveId(),
                    notification: { action: "CREATE", record: new RecordId("t", n), value: {} },
                });
            }
            return performance.now() - started;
        });

    test("5,000 unread ids: it holds a bounded number of entries, at a flat cost for each id", async () => {
        const result = await run(
            Effect.gen(function* () {
                const router = makeRouter();
                const first = yield* routeMany(router, 2_500);
                const second = yield* routeMany(router, 2_500);
                return { first, second, held: yield* router.held };
            }),
        );
        // Staged ids and forgotten ids are each within `unreadQueries`.
        expect(result.held).toBeLessThanOrEqual(2 * unreadQueries);
        // With a cost that grows with the ids already held, the second half is many times slower.
        expect(result.second).toBeLessThan(4 * result.first + 100);
    });

    test("a reader that comes for a forgotten id is told `overflow`", async () => {
        const result = await run(
            Effect.gen(function* () {
                const router = makeRouter();
                const ids = Array.from({ length: unreadQueries + 1 }, liveId);
                for (const id of ids) {
                    yield* router.route({
                        id,
                        notification: { action: "CREATE", record: new RecordId("t", 1), value: {} },
                    });
                }
                // A notification for the forgotten id is let go of: it stays forgotten.
                yield* router.route({ id: ids[0] ?? "", killed: true });
                const first = yield* Effect.exit(
                    Stream.runCollect(router.notifications(asLive(ids[0] ?? ""))),
                );
                const held = yield* router.held;
                return { first, held };
            }),
        );
        const error = Exit.findErrorOption(result.first);
        expect(error._tag === "Some" && error.value.reason).toBe("overflow");
        // The reader took the forgotten id out, and ended: what is left is the staged ids.
        expect(result.held).toBe(unreadQueries);
    });
});

describe("the check a call carries, on an embedded engine (decision 33)", () => {
    const refused = new SurrealUsageError({ reason: "session-closed" });
    const errorOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
        const found = Exit.findErrorOption(exit);
        return found._tag === "Some" ? found.value : undefined;
    };

    test("a call whose check refuses is never handed to the engine, and fails with it", async () => {
        const result = await run(
            Effect.gen(function* () {
                const engine = yield* opened();
                const exit = yield* Effect.exit(
                    engine.shapes.transport.request({
                        method: "query",
                        params: ["CREATE t"],
                        recheck: () => refused,
                    }),
                );
                return { exit, seen: engine.seen.length };
            }),
        );
        expect(errorOf(result.exit)).toBe(refused);
        expect(result.seen).toBe(0);
    });

    test("a `begin` whose check refuses is never handed to the engine, and fails with it", async () => {
        const result = await run(
            Effect.gen(function* () {
                const engine = yield* opened();
                const exit = yield* Effect.exit(
                    engine.shapes.transactions.begin(undefined, { recheck: () => refused }),
                );
                return { exit, seen: engine.seen.length };
            }),
        );
        expect(errorOf(result.exit)).toBe(refused);
        expect(result.seen).toBe(0);
    });

    test("a streamed query whose check refuses is never opened, and fails with it", async () => {
        let opens = 0;
        const result = await run(
            Effect.gen(function* () {
                const engine = yield* opened();
                const native = engine.native;
                const counted = {
                    ...native,
                    queryStream: (payload: Uint8Array) => {
                        opens += 1;
                        return native.queryStream(payload);
                    },
                };
                const scope = yield* Scope.make();
                const shapes = yield* Scope.provide(shapesOf(counted), scope);
                const exit = yield* Effect.exit(
                    Stream.runCollect(
                        Stream.take(
                            shapes.streaming.stream({
                                method: "query",
                                params: ["SELECT * FROM t"],
                                recheck: () => refused,
                            }),
                            1,
                        ),
                    ),
                );
                yield* Scope.close(scope, Exit.void);
                return { exit };
            }),
        );
        expect(errorOf(result.exit)).toBe(refused);
        expect(opens).toBe(0);
    });

    test("a check that lets the call go is made once, and the call is answered", async () => {
        let asked = 0;
        const result = await run(
            Effect.gen(function* () {
                const engine = yield* opened({ answer: () => "surrealdb-4.0.0" });
                const value = yield* engine.shapes.transport.request({
                    method: "version",
                    params: [],
                    recheck: () => {
                        asked += 1;
                        return undefined;
                    },
                });
                return { value, seen: engine.seen.length };
            }),
        );
        expect(result.value).toBe("surrealdb-4.0.0");
        expect(result.seen).toBe(1);
        expect(asked).toBe(1);
    });
});

describe("a call's own timeout, on an embedded engine", () => {
    /** The shapes of an engine that never answers a call nor gives a frame. */
    const silent = Effect.gen(function* () {
        const engine = yield* opened();
        const native: NativeEngine = {
            ...engine.native,
            execute: () => Effect.never,
            queryStream: () => Effect.succeed({ next: Effect.never, close: Effect.void }),
        };
        const scope = yield* Scope.make();
        const shapes = yield* Scope.provide(shapesOf(native), scope);
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        return shapes;
    });

    const failureOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
        const found = Exit.findErrorOption(exit);
        return found._tag === "Some" ? found.value : undefined;
    };

    test("a call the engine never answers fails at its timeout, as sent", async () => {
        const exit = await run(
            Effect.flatMap(silent, (shapes) =>
                Effect.exit(
                    shapes.transport.request({
                        method: "query",
                        params: ["SLEEP 1h"],
                        timeout: "20 millis",
                    }),
                ),
            ),
        );
        const error = failureOf(exit);
        expect(error).toBeInstanceOf(SurrealTimeoutError);
        expect(error instanceof SurrealTimeoutError && error.sent).toBe(true);
    });

    test("a `begin` the engine never answers fails at its timeout", async () => {
        const exit = await run(
            Effect.flatMap(silent, (shapes) =>
                Effect.exit(shapes.transactions.begin(undefined, { timeout: "20 millis" })),
            ),
        );
        expect(failureOf(exit)).toBeInstanceOf(SurrealTimeoutError);
    });

    test("a streamed query whose frames never come fails at its timeout", async () => {
        const exit = await run(
            Effect.flatMap(silent, (shapes) =>
                Effect.exit(
                    Stream.runDrain(
                        shapes.streaming.stream({
                            method: "query",
                            params: ["SLEEP 1h"],
                            timeout: "20 millis",
                        }),
                    ),
                ),
            ),
        );
        expect(failureOf(exit)).toBeInstanceOf(SurrealTimeoutError);
    });
});

describe("closing an embedded engine with a call in flight (A-R14)", () => {
    /** An engine that never answers, whose release is counted. */
    const stuck = Effect.gen(function* () {
        const engine = yield* opened();
        const native: NativeEngine = {
            ...engine.native,
            execute: () => Effect.never,
            queryStream: () => Effect.succeed({ next: Effect.never, close: Effect.void }),
        };
        const scope = yield* Scope.make();
        const shapes = yield* Scope.provide(shapesOf(native), scope);
        return { shapes, close: Scope.close(scope, Exit.void) };
    });

    const reasonOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
        const found = Exit.findErrorOption(exit);
        return found._tag === "Some" && found.value instanceof SurrealCallTerminatedError
            ? found.value.reason
            : undefined;
    };

    test("a call waiting on the engine ends as `closed` when the layer closes", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const engine = yield* stuck;
                const call = yield* Effect.forkScoped(
                    Effect.exit(
                        engine.shapes.transport.request({ method: "query", params: ["SLEEP 1h"] }),
                    ),
                );
                yield* settle;
                yield* engine.close;
                return yield* Fiber.join(call);
            }),
        );
        expect(reasonOf(exit)).toBe("closed");
    });

    test("a streamed query waiting for a frame ends as `closed` when the layer closes", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const engine = yield* stuck;
                const reader = yield* Effect.forkScoped(
                    Effect.exit(
                        Stream.runDrain(
                            engine.shapes.streaming.stream({
                                method: "query",
                                params: ["SLEEP 1h"],
                            }),
                        ),
                    ),
                );
                yield* settle;
                yield* engine.close;
                return yield* Fiber.join(reader);
            }),
        );
        expect(reasonOf(exit)).toBe("closed");
    });
});

describe("an import or an export handed to an embedded engine", () => {
    test("is checked again when handed over: a refusal hands the engine nothing", async () => {
        const result = await run(
            Effect.gen(function* () {
                const engine = yield* opened();
                const via = engine.shapes.transfer.via;
                if (via.kind !== "engine") return undefined;
                const refused = new SurrealUsageError({ reason: "session-closed" });
                const request = { recheck: () => refused, timeout: "1 minute" } as const;
                const imported = yield* Effect.flip(via.import("CREATE a;", request));
                const exported = yield* Effect.flip(via.export(new Uint8Array([0xa0]), request));
                const allowed = { recheck: () => undefined, timeout: "1 minute" } as const;
                yield* via.import("CREATE a;", allowed);
                return { imported, exported, transfers: engine.counts.transfers };
            }),
        );
        expect(result?.imported).toEqual(new SurrealUsageError({ reason: "session-closed" }));
        expect(result?.exported).toEqual(new SurrealUsageError({ reason: "session-closed" }));
        expect(result?.transfers).toBe(1);
    });
});

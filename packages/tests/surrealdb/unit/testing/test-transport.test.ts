/**
 * The scripted transport of `surrealdb/testing`, under a test clock. Its types are proved in
 * `typecheck/testing/test-transport.ts`; what is here is what a type cannot say: when a fault
 * fires, in what order answers come back, and what each failure says about delivery.
 */
import { describe, expect, test } from "bun:test";
import {
    Capability,
    deliveryOf,
    LiveQueryId,
    SurrealNotFoundError,
    SurrealTransport,
    SurrealUsageError,
    type Transport,
    WireValueError,
} from "@surrealdb/effect";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
    Fault,
    layer,
    layerCallsOnly,
    TestTransport,
    type TestTransportOptions,
} from "../../../../sdk/src/testing/index.ts";

type Tagged = { readonly _tag: string };

/** Lets forked fibers run up to their next wait. */
const settle = Effect.gen(function* () {
    for (let turn = 0; turn < 16; turn++) yield* Effect.yieldNow;
});

/** Runs a program against a scripted transport, under the test clock. */
const run = <A, E>(
    program: Effect.Effect<A, E, SurrealTransport | Capability.All | TestTransport>,
    options?: TestTransportOptions,
): Promise<A> =>
    Effect.runPromise(
        Effect.scoped(Effect.provide(program, Layer.merge(layer(options), TestClock.layer()))),
    );

const errorOf = <A, E extends Tagged>(exit: Exit.Exit<A, E>): E | undefined => {
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" ? found.value : undefined;
};

const query = (text: string): Transport.Call => ({ method: "query", params: [text] });

const script: TestTransportOptions["script"] = {
    query: (call) => Effect.succeed(call.params[0]),
};

describe("surrealdb/testing: the script answers", () => {
    test("each method by its handler, and a method left out with null", async () => {
        const answers = await run(
            Effect.gen(function* () {
                const transport = yield* SurrealTransport;
                return [
                    yield* transport.request(query("RETURN 1")),
                    yield* transport.request({ method: "ping", params: [] }),
                    yield* transport.request({ method: "version", params: [] }),
                ];
            }),
            { script, version: "surrealdb-3.3.4" },
        );
        expect(answers).toEqual(["RETURN 1", null, "surrealdb-3.3.4"]);
    });

    test("a server error is the call's failure, and it was answered", async () => {
        const failure = new SurrealNotFoundError({
            code: -32000,
            message: "no such table",
            details: { kind: "Table", details: { name: "person" } },
            statement: undefined,
        });
        const exit = await run(
            Effect.gen(function* () {
                const transport = yield* SurrealTransport;
                return yield* Effect.exit(transport.request(query("SELECT * FROM person")));
            }),
            { script: { query: () => Effect.fail(failure) } },
        );
        expect(errorOf(exit)).toBe(failure);
        expect(deliveryOf(failure)).toBe("answered");
    });

    test("every call written is received, in order, frozen, at the clock's time", async () => {
        const received = await run(
            Effect.gen(function* () {
                const transport = yield* SurrealTransport;
                const controls = yield* TestTransport;
                yield* transport.request(query("A"));
                yield* TestClock.adjust("5 seconds");
                yield* transport.request(query("B"));
                return yield* controls.received;
            }),
            { script },
        );
        expect(received.map((record) => [record.call.params[0], record.at])).toEqual([
            ["A", 0],
            ["B", 5000],
        ]);
        expect(Object.isFrozen(received)).toBe(true);
        expect(Object.isFrozen(received[0])).toBe(true);
        expect(Object.isFrozen(received[0]?.call)).toBe(true);
    });

    test("a call the wire cannot carry is refused as the real transports refuse it: never written, SurrealEncodeError", async () => {
        const outcome = await run(
            Effect.gen(function* () {
                const transport = yield* SurrealTransport;
                const controls = yield* TestTransport;
                const refused = yield* Effect.exit(
                    transport.request({
                        method: "query",
                        params: ["RETURN $f", { f: { toSQL: () => "f" } }],
                    }),
                );
                const mapped = yield* Effect.exit(
                    transport.request({ method: "query", params: ["RETURN $m", { m: new Map() }] }),
                );
                const next = yield* transport.request(query("RETURN 1"));
                return { refused, mapped, next, received: yield* controls.received };
            }),
            { script },
        );
        for (const exit of [outcome.refused, outcome.mapped]) {
            const error = errorOf(exit);
            expect(error?._tag).toBe("SurrealEncodeError");
            expect(error === undefined ? undefined : deliveryOf(error)).toBe("never-sent");
            expect(
                error !== undefined && "cause" in error && error.cause instanceof WireValueError,
            ).toBe(true);
        }
        // Neither was written; the next call was, and was answered.
        expect(outcome.received.map((record) => record.call.params[0])).toEqual(["RETURN 1"]);
        expect(outcome.next).toBe("RETURN 1");
    });
});

describe("surrealdb/testing: faults", () => {
    test("refuse: the call is never written, and is safe to send again", async () => {
        const [exit, received] = await run(
            Effect.gen(function* () {
                const transport = yield* SurrealTransport;
                const controls = yield* TestTransport;
                yield* controls.inject(Fault.refuse("reconnect-exhausted"));
                const exit = yield* Effect.exit(transport.request(query("A")));
                return [exit, yield* controls.received] as const;
            }),
            { script },
        );
        const error = errorOf(exit);
        expect(error?._tag).toBe("SurrealConnectionUnavailableError");
        expect(error !== undefined && deliveryOf(error)).toBe("never-sent");
        expect(received).toHaveLength(0);
    });

    test("a fault applies to the calls it names, as many times as it is given", async () => {
        const outcomes = await run(
            Effect.gen(function* () {
                const transport = yield* SurrealTransport;
                const controls = yield* TestTransport;
                yield* controls.inject(Fault.refuse("closed"), { method: "query", times: 2 });
                const ping = yield* Effect.exit(transport.request({ method: "ping", params: [] }));
                const first = yield* Effect.exit(transport.request(query("A")));
                const second = yield* Effect.exit(transport.request(query("B")));
                const third = yield* Effect.exit(transport.request(query("C")));
                return [ping, first, second, third].map(Exit.isSuccess);
            }),
            { script },
        );
        expect(outcomes).toEqual([true, false, false, true]);
    });

    test("stall: the call is written and a timeout says so", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const transport = yield* SurrealTransport;
                const controls = yield* TestTransport;
                yield* controls.inject(Fault.stall);
                const fiber = yield* Effect.forkChild(Effect.exit(transport.request(query("A"))));
                yield* settle;
                yield* TestClock.adjust("9 seconds");
                expect(fiber.pollUnsafe()).toBeUndefined();
                yield* TestClock.adjust("1 second");
                return yield* Fiber.join(fiber);
            }),
            { script, requestTimeout: "10 seconds" },
        );
        const error = errorOf(exit);
        expect(error?._tag).toBe("SurrealTimeoutError");
        expect(error !== undefined && deliveryOf(error)).toBe("outcome-unknown");
    });

    test("a call that waited for a connection and timed out was not sent", async () => {
        const [exit, received] = await run(
            Effect.gen(function* () {
                const transport = yield* SurrealTransport;
                const controls = yield* TestTransport;
                const fiber = yield* Effect.forkChild(Effect.exit(transport.request(query("A"))));
                yield* settle;
                yield* TestClock.adjust("10 seconds");
                return [yield* Fiber.join(fiber), yield* controls.received] as const;
            }),
            { script, startup: "connecting", requestTimeout: "10 seconds" },
        );
        const error = errorOf(exit);
        expect(error?._tag).toBe("SurrealTimeoutError");
        expect(error !== undefined && deliveryOf(error)).toBe("never-sent");
        expect(received).toHaveLength(0);
    });

    test("drop: every written call is terminated, and a later call waits for connect and is written once", async () => {
        const [stalled, dropped, later, received, statuses] = await run(
            Effect.gen(function* () {
                const transport = yield* SurrealTransport;
                const controls = yield* TestTransport;
                yield* controls.inject(Fault.stall);
                const stalled = yield* Effect.forkChild(Effect.exit(transport.request(query("A"))));
                yield* settle;
                yield* controls.inject(Fault.drop);
                const dropped = yield* Effect.exit(transport.request(query("B")));
                const status = yield* transport.status.current;
                const later = yield* Effect.forkChild(transport.request(query("C")));
                yield* settle;
                expect(later.pollUnsafe()).toBeUndefined();
                yield* controls.connect;
                return [
                    yield* Fiber.join(stalled),
                    dropped,
                    yield* Fiber.join(later),
                    yield* controls.received,
                    [status, yield* transport.status.current],
                ] as const;
            }),
            { script },
        );
        for (const exit of [stalled, dropped]) {
            const error = errorOf(exit);
            expect(error?._tag).toBe("SurrealCallTerminatedError");
            expect(error !== undefined && deliveryOf(error)).toBe("outcome-unknown");
        }
        expect(later).toBe("C");
        expect(received.map((record) => record.call.params[0])).toEqual(["A", "B", "C"]);
        expect(statuses).toEqual(["reconnecting", "connected"]);
    });

    test("delay: the answer comes at its time on the clock, not before", async () => {
        const answer = await run(
            Effect.gen(function* () {
                const transport = yield* SurrealTransport;
                const controls = yield* TestTransport;
                yield* controls.inject(Fault.delay("3 seconds"));
                const fiber = yield* Effect.forkChild(transport.request(query("A")));
                yield* settle;
                yield* TestClock.adjust("2999 millis");
                expect(fiber.pollUnsafe()).toBeUndefined();
                yield* TestClock.adjust("1 millis");
                return yield* Fiber.join(fiber);
            }),
            { script },
        );
        expect(answer).toBe("A");
    });

    test("hold and release: answers come back in the order the test chooses", async () => {
        const order = await run(
            Effect.gen(function* () {
                const transport = yield* SurrealTransport;
                const controls = yield* TestTransport;
                yield* controls.inject(Fault.hold, { times: 3 });
                const answered: Array<unknown> = [];
                const fibers = yield* Effect.forEach(["A", "B", "C"], (text) =>
                    Effect.forkChild(
                        Effect.tap(transport.request(query(text)), (answer) =>
                            Effect.sync(() => answered.push(answer)),
                        ),
                    ),
                );
                yield* settle;
                const held = yield* controls.held;
                expect(held.map((record) => record.call.params[0])).toEqual(["A", "B", "C"]);
                const released = yield* controls.release([...held].reverse());
                yield* Effect.forEach(fibers, Fiber.join);
                expect(yield* controls.held).toHaveLength(0);
                return [released, answered];
            }),
            { script },
        );
        expect(order).toEqual([3, ["C", "B", "A"]]);
    });

    test("garble: the answer cannot be read, and the outcome is unknown", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const transport = yield* SurrealTransport;
                const controls = yield* TestTransport;
                yield* controls.inject(Fault.garble);
                return yield* Effect.exit(transport.request(query("A")));
            }),
            { script },
        );
        const error = errorOf(exit);
        expect(error?._tag).toBe("SurrealProtocolError");
        expect(error !== undefined && deliveryOf(error)).toBe("outcome-unknown");
    });

    test("close: a written call is terminated, a waiting call and every later one refused", async () => {
        const [written, waiting, after] = await run(
            Effect.gen(function* () {
                const transport = yield* SurrealTransport;
                const controls = yield* TestTransport;
                yield* controls.inject(Fault.stall);
                const written = yield* Effect.forkChild(Effect.exit(transport.request(query("A"))));
                yield* settle;
                yield* controls.disconnect;
                const waiting = yield* Effect.forkChild(Effect.exit(transport.request(query("B"))));
                yield* settle;
                yield* controls.close();
                return [
                    yield* Fiber.join(written),
                    yield* Fiber.join(waiting),
                    yield* Effect.exit(transport.request(query("C"))),
                ] as const;
            }),
            { script },
        );
        expect(errorOf(written)).toMatchObject({
            _tag: "SurrealCallTerminatedError",
            reason: "disconnected",
        });
        expect(errorOf(waiting)).toMatchObject({
            _tag: "SurrealConnectionUnavailableError",
            reason: "closed",
        });
        expect(errorOf(after)).toMatchObject({
            _tag: "SurrealConnectionUnavailableError",
            reason: "closed",
        });
    });

    test("interrupting a call abandons it: its late answer goes nowhere, and the next call is answered", async () => {
        const [next, held] = await run(
            Effect.gen(function* () {
                const transport = yield* SurrealTransport;
                const controls = yield* TestTransport;
                yield* controls.inject(Fault.hold);
                const fiber = yield* Effect.forkChild(transport.request(query("A")));
                yield* settle;
                yield* Fiber.interrupt(fiber);
                return [yield* transport.request(query("B")), yield* controls.held] as const;
            }),
            { script },
        );
        expect(next).toBe("B");
        expect(held).toHaveLength(0);
    });
});

describe("surrealdb/testing: capabilities", () => {
    const id = LiveQueryId("0189d8b3-0000-7000-8000-000000000001");
    const notification = (n: number): Transport.LiveNotification => ({
        action: "CREATE",
        record: n,
        value: { n },
    });

    test("live: notifications sent before the stream is read are staged, then the end after all of them", async () => {
        const [values, exit] = await run(
            Effect.gen(function* () {
                const live = yield* Capability.Live;
                const controls = yield* TestTransport;
                for (let n = 0; n < 500; n++) yield* controls.notify(id, notification(n));
                yield* controls.kill(id);
                const values: Array<unknown> = [];
                const exit = yield* Effect.exit(
                    Stream.runForEach(live.notifications(id), (event) =>
                        Effect.sync(() => values.push(event.record)),
                    ),
                );
                return [values, exit] as const;
            }),
        );
        expect(values).toEqual(Array.from({ length: 500 }, (_, n) => n));
        expect(errorOf(exit)).toMatchObject({ _tag: "SurrealLiveClosedError", reason: "killed" });
    });

    test("live: a dropped connection ends the stream with disconnected, after what it holds", async () => {
        const [values, exit] = await run(
            Effect.gen(function* () {
                const live = yield* Capability.Live;
                const controls = yield* TestTransport;
                yield* controls.notify(id, notification(1));
                yield* controls.disconnect;
                const values: Array<unknown> = [];
                const exit = yield* Effect.exit(
                    Stream.runForEach(live.notifications(id), (event) =>
                        Effect.sync(() => values.push(event.record)),
                    ),
                );
                return [values, exit] as const;
            }),
        );
        expect(values).toEqual([1]);
        expect(errorOf(exit)).toMatchObject({
            _tag: "SurrealLiveClosedError",
            reason: "disconnected",
        });
    });

    test("sessions and transactions go through the script and its faults, and each id is new", async () => {
        const [sessions, transactions, methods] = await run(
            Effect.gen(function* () {
                const capability = yield* Capability.Sessions;
                const tx = yield* Capability.Transactions;
                const controls = yield* TestTransport;
                const first = yield* capability.attach;
                const second = yield* capability.attach;
                const begun = yield* tx.begin(first);
                const again = yield* tx.begin(first);
                yield* tx.commit(begun, first);
                yield* tx.cancel(again, first);
                yield* capability.detach(second);
                const received = yield* controls.received;
                return [
                    [first, second],
                    [begun, again],
                    received.map((record) => [record.call.method, record.call.session]),
                ] as const;
            }),
        );
        expect(new Set(sessions).size).toBe(2);
        expect(new Set(transactions).size).toBe(2);
        expect(methods).toEqual([
            ["attach", sessions[0]],
            ["attach", sessions[1]],
            ["begin", sessions[0]],
            ["begin", sessions[0]],
            ["commit", sessions[0]],
            ["cancel", sessions[0]],
            ["detach", sessions[1]],
        ]);
    });

    test("a feature the server's version lacks fails before anything is sent", async () => {
        const [begin, stream, received] = await run(
            Effect.gen(function* () {
                const tx = yield* Capability.Transactions;
                const streaming = yield* Capability.Streaming;
                const controls = yield* TestTransport;
                return [
                    yield* Effect.exit(tx.begin(undefined)),
                    yield* Effect.exit(Stream.runCollect(streaming.stream(query("A")))),
                    yield* controls.received,
                ] as const;
            }),
            { features: ["sessions"], version: "surrealdb-2.9.0" },
        );
        expect(errorOf(begin)).toMatchObject({
            _tag: "SurrealUnsupportedFeatureError",
            feature: "transactions",
            version: "surrealdb-2.9.0",
        });
        expect(errorOf(stream)).toMatchObject({
            _tag: "SurrealUnsupportedFeatureError",
            feature: "query-streaming",
        });
        expect(received).toHaveLength(0);
    });

    test("streaming: an answer of many rows is streamed one row at a time", async () => {
        const rows = await run(
            Effect.gen(function* () {
                const streaming = yield* Capability.Streaming;
                return yield* Stream.runCollect(streaming.stream(query("A")));
            }),
            { script: { query: () => Effect.succeed([1, 2, 3]) } },
        );
        expect(Array.from(rows)).toEqual([
            { kind: "rows", statement: 0, batch: 0, rows: [1] },
            { kind: "rows", statement: 0, batch: 1, rows: [2] },
            { kind: "rows", statement: 0, batch: 2, rows: [3] },
            { kind: "finished", statement: 0, batch: 3 },
        ]);
    });

    test("every capability holds the transport's own connection", async () => {
        const same = await run(
            Effect.gen(function* () {
                const transport = yield* SurrealTransport;
                const granted = [
                    yield* Capability.Live,
                    yield* Capability.Sessions,
                    yield* Capability.Transactions,
                    yield* Capability.Streaming,
                ];
                return granted.every(
                    (capability) => capability.connection === transport.connection,
                );
            }),
        );
        expect(same).toBe(true);
    });

    test("the calls-only layer provides no capability at run time either", async () => {
        const found = await Effect.runPromise(
            Effect.scoped(
                Effect.provide(
                    Effect.gen(function* () {
                        yield* SurrealTransport;
                        return yield* Effect.serviceOption(Capability.Live);
                    }),
                    layerCallsOnly(),
                ),
            ),
        );
        expect(found._tag).toBe("None");
    });
});

describe("surrealdb/testing: lifetime", () => {
    test("closing the layer's scope closes the connection: a call still waiting is refused", async () => {
        const [exit, status] = await Effect.runPromise(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const context = yield* Layer.buildWithScope(
                    layer({ startup: "connecting" }),
                    scope,
                );
                const transport = Context.get(context, SurrealTransport);
                const fiber = yield* Effect.forkChild(Effect.exit(transport.request(query("A"))));
                yield* settle;
                yield* Scope.close(scope, Exit.void);
                return [yield* Fiber.join(fiber), yield* transport.status.current] as const;
            }),
        );
        expect(errorOf(exit)).toMatchObject({
            _tag: "SurrealConnectionUnavailableError",
            reason: "closed",
        });
        expect(status).toBe("closed");
    });
});

describe("surrealdb/testing: the check a call carries (decision 33)", () => {
    const ended = new SurrealUsageError({ reason: "session-closed" });

    /**
     * Starts `made` while the connection waits, ends what admitted it, then connects: the check
     * is made as the call is about to be written, not as it was made.
     */
    const lateCheck = <A, E extends Tagged>(
        made: (
            check: () => SurrealUsageError | undefined,
        ) => Effect.Effect<A, E, SurrealTransport | Capability.All>,
    ) =>
        run(
            Effect.scoped(
                Effect.gen(function* () {
                    const controls = yield* TestTransport;
                    let over = false;
                    const fiber = yield* Effect.forkScoped(
                        Effect.exit(made(() => (over ? ended : undefined))),
                    );
                    yield* settle;
                    over = true;
                    yield* controls.connect;
                    yield* settle;
                    const exit = yield* Fiber.join(fiber);
                    return { exit, received: (yield* controls.received).length };
                }),
            ),
            { startup: "connecting", script },
        );

    test("a call whose check fails as it is written is not received, and fails with it", async () => {
        const result = await lateCheck((recheck) =>
            Effect.flatMap(SurrealTransport, (transport) =>
                transport.request({ ...query("CREATE t"), recheck }),
            ),
        );
        expect(errorOf(result.exit)).toBe(ended);
        expect(result.received).toBe(0);
    });

    test("a `begin` whose check fails as it is written is not received, and fails with it", async () => {
        const result = await lateCheck((recheck) =>
            Effect.flatMap(Capability.Transactions, (transactions) =>
                transactions.begin(undefined, { recheck }),
            ),
        );
        expect(errorOf(result.exit)).toBe(ended);
        expect(result.received).toBe(0);
    });

    test("a streamed query whose check fails as it is written is not received, and fails with it", async () => {
        const result = await lateCheck((recheck) =>
            Effect.flatMap(Capability.Streaming, (streaming) =>
                Stream.runDrain(streaming.stream({ ...query("CREATE t"), recheck })),
            ),
        );
        expect(errorOf(result.exit)).toBe(ended);
        expect(result.received).toBe(0);
    });

    test("a check that lets the call go is not received as part of the call", async () => {
        const received = await run(
            Effect.gen(function* () {
                const transport = yield* SurrealTransport;
                const controls = yield* TestTransport;
                yield* transport.request({ ...query("RETURN 1"), recheck: () => undefined });
                return yield* controls.received;
            }),
            { script },
        );
        expect(received).toHaveLength(1);
        expect(Object.keys(received[0]?.call ?? {})).toEqual(["method", "params"]);
    });
});

describe("surrealdb/testing: a call's own timeout", () => {
    test("a stalled call fails at its own timeout, as sent, with no transport timeout", async () => {
        const result = await run(
            Effect.gen(function* () {
                const transport = yield* SurrealTransport;
                const controls = yield* TestTransport;
                yield* controls.inject(Fault.stall);
                const fiber = yield* Effect.forkChild(
                    Effect.exit(transport.request({ ...query("A"), timeout: "2 seconds" })),
                );
                yield* settle;
                yield* TestClock.adjust("2 seconds");
                return { exit: yield* Fiber.join(fiber) };
            }),
            { script },
        );
        const error = errorOf(result.exit);
        expect(error?._tag).toBe("SurrealTimeoutError");
        expect(error !== undefined && deliveryOf(error)).toBe("outcome-unknown");
    });

    test("a call's timeout takes the place of the transport's, and covers the wait for a connection", async () => {
        const result = await run(
            Effect.gen(function* () {
                const transport = yield* SurrealTransport;
                const controls = yield* TestTransport;
                const fiber = yield* Effect.forkChild(
                    Effect.exit(transport.request({ ...query("A"), timeout: "1 second" })),
                );
                yield* settle;
                yield* TestClock.adjust("1 second");
                return { exit: yield* Fiber.join(fiber), received: yield* controls.received };
            }),
            { script, startup: "connecting", requestTimeout: "1 hour" },
        );
        const error = errorOf(result.exit);
        expect(error?._tag).toBe("SurrealTimeoutError");
        expect(error !== undefined && deliveryOf(error)).toBe("never-sent");
        expect(result.received).toHaveLength(0);
    });

    test("a `begin` and a streamed query are under their own timeout", async () => {
        const result = await run(
            Effect.gen(function* () {
                const transactions = yield* Capability.Transactions;
                const streaming = yield* Capability.Streaming;
                const controls = yield* TestTransport;
                yield* controls.inject(Fault.stall, { times: 2 });
                const begun = yield* Effect.forkChild(
                    Effect.exit(transactions.begin(undefined, { timeout: "1 second" })),
                );
                const streamed = yield* Effect.forkChild(
                    Effect.exit(
                        Stream.runDrain(
                            streaming.stream({ ...query("SELECT 1"), timeout: "1 second" }),
                        ),
                    ),
                );
                yield* settle;
                yield* TestClock.adjust("1 second");
                return [yield* Fiber.join(begun), yield* Fiber.join(streamed)] as const;
            }),
            { script },
        );
        expect([errorOf(result[0])?._tag, errorOf(result[1])?._tag]).toEqual([
            "SurrealTimeoutError",
            "SurrealTimeoutError",
        ]);
    });
});

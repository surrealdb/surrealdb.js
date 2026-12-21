/**
 * Decision 14: the Promise facade over one `ManagedRuntime`. What a type cannot prove is here:
 * that each method reaches the core's operation of the same name with the caller's arguments,
 * that a Promise settles from the call's exit in the order `run.ts` states, that a signal and a
 * timeout interrupt the call, and that closing settles the calls in flight with the client's own
 * error before the runtime goes (decision 22).
 */
import { describe, expect, test } from "bun:test";
import * as Core from "@surrealdb/effect";
import {
    SurrealCallTerminatedError,
    SurrealConnectError,
    SurrealConnectionUnavailableError,
    SurrealDecodeError,
    SurrealQueryError,
    Surreal as SurrealService,
    Table,
} from "@surrealdb/effect";
import { Deferred, Effect, Layer, Schedule, Schema, Stream } from "effect";
import * as TestClock from "effect/testing/TestClock";
import * as Facade from "../../../../sdk/src/promise/index.ts";
import * as TestTransport from "../../../../sdk/src/testing/index.ts";
import {
    fakeConnection,
    fakeLayer,
    fakeLayerForking,
    fakeLayerWithAll,
    fakeRenewal,
    type Reached,
} from "./fake.ts";
import { queryError, reason } from "./support.ts";

const person = new Table("person");
const Person = Schema.Struct({ name: Schema.String });

describe("decision 14: a method runs the core's operation of the same name", () => {
    test("arguments reach the core, and signal and timeout do not", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const signal = new AbortController().signal;
        await db.select(person);
        await db.select(person, { signal, timeout: 1000 });
        await db.create(person, { content: { name: "a" }, signal });
        await db.query("RETURN 1", { bindings: { a: 1 } });
        await db.run("fn::f", [1, 2]);
        await db.run("fn::f");
        await db.relate(new Core.RecordId("a", 1), new Table("e"), new Core.RecordId("b", 2));
        await db.use({ namespace: Core.Namespace("ns") });
        await db.set("x", 1, { signal });
        await db.invalidate();
        expect(reached).toEqual([
            { name: "select", args: [person] },
            { name: "select", args: [person] },
            { name: "create", args: [person, { content: { name: "a" } }] },
            { name: "query", args: ["RETURN 1", { bindings: { a: 1 } }] },
            { name: "run", args: ["fn::f", [1, 2]] },
            { name: "run", args: ["fn::f"] },
            {
                name: "relate",
                args: [new Core.RecordId("a", 1), new Table("e"), new Core.RecordId("b", 2)],
            },
            { name: "use", args: [{ namespace: "ns" }] },
            { name: "set", args: ["x", 1] },
            { name: "invalidate", args: [] },
        ]);
    });

    test("the members the client added reach the core, and signal and timeout do not", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayerWithAll(reached));
        const signal = new AbortController().signal;
        await db.gql("MATCH (n) RETURN n", { signal });
        await db.queryAnswers("RETURN 1", { bindings: { a: 1 }, timeout: 1000 });
        await db.gqlAnswers("MATCH (n) RETURN n", { bindings: { a: 1 }, signal });
        await db.queryTraced("RETURN 1", { kinds: ["relations"] });
        const chunks: Array<unknown> = [];
        for await (const chunk of db.queryStream("RETURN 1")) chunks.push(chunk);
        await db.auth();
        await db.revoke();
        await db.pgsql("SELECT 1", { rowMode: "array", signal });
        await db.mysql("SELECT 1");
        await db.reset();
        await db.startup({ timeout: 1000 });
        await using forked = await db.fork();
        await forked.select(person);
        expect(reached).toEqual([
            { name: "gql", args: ["MATCH (n) RETURN n"] },
            { name: "queryAnswers", args: ["RETURN 1", { bindings: { a: 1 } }] },
            { name: "gqlAnswers", args: ["MATCH (n) RETURN n", { bindings: { a: 1 } }] },
            { name: "queryTraced", args: ["RETURN 1", { kinds: ["relations"] }] },
            { name: "queryStream", args: ["RETURN 1"] },
            { name: "auth", args: [] },
            { name: "revoke", args: [] },
            { name: "pgsql", args: ["SELECT 1", { rowMode: "array" }] },
            { name: "mysql", args: ["SELECT 1"] },
            { name: "reset", args: [] },
            { name: "startup", args: [] },
            { name: "fork", args: [] },
            { name: "select", args: [person] },
        ]);
        expect(chunks).toEqual([{ name: "queryStream", args: ["RETURN 1"] }]);
    });

    test("a failed renewal is read from the core's status view, the same value", async () => {
        await using db = await Facade.SurrealClient.connect(fakeLayer([]));
        expect(await db.renewal()).toBe(fakeRenewal);
        const seen: Array<unknown> = [];
        for await (const each of db.renewalChanges()) seen.push(each);
        expect(seen).toEqual([fakeRenewal]);
        expect(seen[0]).toBe(fakeRenewal);
    });

    test("a session's state is read from the core", async () => {
        await using db = await Facade.SurrealClient.connect(fakeLayer([]));
        expect(db.id).toBeUndefined();
        expect(await db.namespace()).toBe(Core.Namespace("ns"));
        expect(await db.database()).toBe(Core.Database("db"));
        expect(await db.variables()).toEqual({ x: 1 });
        expect(await db.accessToken()).toBeUndefined();
        expect(await db.closed()).toBe(false);
        expect(db.supports("refresh-tokens")).toBe(true);
        expect(db.supports("sessions")).toBe(false);
    });

    test("decision 36: a decoder in the options always reaches the core", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        await db.select(person, { decoder: Person, timeout: 1000 });
        expect(reached).toEqual([{ name: "select", args: [person, { decoder: Person }] }]);
    });

    test("decision 36: a decoder that is a getter of a class reaches the core, and signal and timeout do not", async () => {
        // The getter is on the prototype and reads a private field: a copy of the object would
        // hold neither, and the facade would lose the decoder.
        class Options {
            readonly #decoder = Person;
            readonly signal = new AbortController().signal;
            readonly timeout = 1000;
            get decoder() {
                return this.#decoder;
            }
        }
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        await db.select(person, new Options());
        const [call] = reached;
        const options = call?.args[1];
        expect(options).toBeInstanceOf(Object);
        if (typeof options !== "object" || options === null) throw new Error("no options");
        expect(Reflect.get(options, "decoder")).toBe(Person);
        expect(Reflect.get(options, "signal")).toBeUndefined();
        expect(Reflect.get(options, "timeout")).toBeUndefined();
        expect("signal" in options).toBe(false);
    });

    test("decision 36: the core decodes with a decoder that is no own field, and refuses what does not fit", async () => {
        // The core over the scripted transport, so the decoder is run, not only handed on. The
        // server answers a number where the decoder takes a string.
        const answering = Core.Surreal.layer().pipe(
            Layer.provide(
                TestTransport.layer({
                    script: {
                        run: () => Effect.succeed(99),
                        query: () => Effect.succeed([{ status: "OK", time: "1ms", result: 99 }]),
                    },
                }),
            ),
        );
        class Getter {
            readonly #decoder = Schema.String;
            get decoder() {
                return this.#decoder;
            }
        }
        const inherited: { readonly decoder: typeof Schema.String } = Object.create({
            decoder: Schema.String,
        });
        const own = { decoder: Schema.String };
        await using db = await Facade.SurrealClient.connect(answering);
        for (const options of [new Getter(), inherited, own]) {
            expect(await reason(db.run("fn::f", [], options))).toBeInstanceOf(SurrealDecodeError);
        }
        // The control: with no decoder the same answer is the server's value.
        expect(await db.run("fn::f", [])).toBe(99);
    });

    test("N07: a decoder that is an own field not enumerable, of a plain or a null-prototype object, reaches the core", async () => {
        const answering = Core.Surreal.layer().pipe(
            Layer.provide(
                TestTransport.layer({
                    script: {
                        run: () => Effect.succeed(99),
                        query: () => Effect.succeed([{ status: "OK", time: "1ms", result: 99 }]),
                    },
                }),
            ),
        );
        const hidden = (options: object) =>
            Object.defineProperty(options, "decoder", { value: Schema.String, enumerable: false });
        const plain = hidden({});
        const bare = hidden(Object.create(null));
        await using db = await Facade.SurrealClient.connect(answering);
        for (const options of [plain, bare]) {
            expect(await reason(db.run("fn::f", [], options))).toBeInstanceOf(SurrealDecodeError);
        }
    });

    test("decision 36: a transaction's options that are no own fields reach the core", async () => {
        const retry = Schedule.recurs(2);
        class Options {
            readonly signal = new AbortController().signal;
            get retryConflicts() {
                return retry;
            }
        }
        const given: Array<unknown> = [];
        await using db = await Facade.SurrealClient.connect(
            fakeLayerWithAll([], {
                withTransaction: (_body, options) => {
                    given.push(options);
                    return Effect.void;
                },
            }),
        );
        await db.withTransaction(async () => undefined, new Options());
        const [options] = given;
        if (typeof options !== "object" || options === null) throw new Error("no options");
        expect(Reflect.get(options, "retryConflicts")).toBe(retry);
        expect("signal" in options).toBe(false);
    });

    test("the success is the core's value, the same object", async () => {
        const value = { name: "a" };
        const db = await Facade.SurrealClient.connect(
            fakeLayer([], { select: () => Effect.succeed(value) }),
        );
        expect(await db.select(person)).toBe(value);
        await db.close();
    });

    test("an Effect program runs with the client's services", async () => {
        await using db = await Facade.SurrealClient.connect(fakeLayer([]));
        const version = await db.runEffect(
            Effect.flatMap(Effect.service(SurrealService), (connection) => connection.version),
        );
        expect(version).toBe("3.3.4");
        expect(await db.status()).toBe("connected");
        expect(await db.version()).toBe("3.3.4");
    });
});

describe("decision 14: a program runs on the client or the session it was given to", () => {
    const selected = Effect.flatMap(Effect.service(SurrealService), (surreal) =>
        surreal.select(person),
    );

    test("a session's program reaches that session, and the connection for what only it has", async () => {
        const onClient: Array<Reached> = [];
        const onSession: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayerForking(onClient, onSession));
        await using session = await db.fork();
        await session.runEffect(selected);
        expect(onSession).toEqual([{ name: "select", args: [person] }]);
        expect(onClient).toEqual([]);
        const version = await session.runEffect(
            Effect.flatMap(Effect.service(SurrealService), (surreal) => surreal.version),
        );
        expect(version).toBe("3.3.4");
        await session.runEffect(
            Effect.flatMap(Effect.service(SurrealService), (surreal) =>
                Effect.scoped(surreal.newSession()),
            ),
        );
        expect(onClient).toEqual([{ name: "newSession", args: [] }]);
        await db.runEffect(selected);
        expect(onClient).toEqual([
            { name: "newSession", args: [] },
            { name: "select", args: [person] },
        ]);
        expect(onSession).toEqual([{ name: "select", args: [person] }]);
    });

    test("a session's program settles as the facade's calls do", async () => {
        await using db = await Facade.SurrealClient.connect(fakeLayerForking([], []));
        const session = await db.fork();
        const error = queryError("no");
        expect(await reason(session.runEffect(Effect.fail(error)))).toBe(error);
        const timedOut = await reason(session.runEffect(Effect.never, { timeout: 5 }));
        expect(timedOut).toBeInstanceOf(DOMException);
        expect(timedOut).toMatchObject({ name: "TimeoutError" });
        const controller = new AbortController();
        const aborted = reason(session.runEffect(Effect.never, { signal: controller.signal }));
        controller.abort("stop");
        expect(await aborted).toBe("stop");
        await db.close();
        const closed = await reason(session.runEffect(selected));
        expect(closed).toBeInstanceOf(SurrealConnectionUnavailableError);
        expect(closed).toMatchObject({ reason: "closed" });
    });
});

describe("decision 14: a typed failure rejects with the same error instance", () => {
    test("instanceof the class the core exports, and its tag", async () => {
        const error = queryError("no");
        await using db = await Facade.SurrealClient.connect(
            fakeLayer([], { select: () => Effect.fail(error) }),
        );
        const rejected = await reason(db.select(person));
        expect(rejected).toBe(error);
        expect(rejected).toBeInstanceOf(SurrealQueryError);
        expect(rejected).toBeInstanceOf(Facade.SurrealQueryError);
        expect(Facade.isSurrealError(rejected)).toBe(true);
    });

    test("an operation that throws when called rejects with what it threw", async () => {
        const thrown = new TypeError("thrown");
        await using db = await Facade.SurrealClient.connect(
            fakeLayer([], {
                select: () => {
                    throw thrown;
                },
            }),
        );
        expect(await reason(db.select(person))).toBe(thrown);
    });

    test("a failed build rejects connect with the layer's error instance", async () => {
        const error = new SurrealConnectError({ attempts: 3, cause: "refused" });
        const layer = Layer.effect(SurrealService, Effect.fail(error));
        expect(await reason(Facade.SurrealClient.connect(layer))).toBe(error);
    });
});

describe("decision 22: closing settles each call in flight with the client's own error", () => {
    const pendingLayer = (finalized: Array<string>) =>
        Layer.effect(
            SurrealService,
            Effect.gen(function* () {
                const written = yield* Deferred.make<never, SurrealCallTerminatedError>();
                yield* Effect.addFinalizer(() =>
                    Effect.sync(() => finalized.push("connection")).pipe(
                        Effect.andThen(
                            Deferred.fail(
                                written,
                                new SurrealCallTerminatedError({
                                    method: "query",
                                    reason: "closed",
                                }),
                            ),
                        ),
                    ),
                );
                return fakeConnection([], { select: () => Deferred.await(written) });
            }),
        );

    test("a written call rejects with SurrealCallTerminatedError, not an interruption", async () => {
        const finalized: Array<string> = [];
        const db = await Facade.SurrealClient.connect(pendingLayer(finalized));
        const pending = reason(db.select(person));
        await db.close();
        const rejected = await pending;
        expect(rejected).toBeInstanceOf(SurrealCallTerminatedError);
        expect(finalized).toEqual(["connection"]);
    });

    test("a call made after closing rejects at once, and the core is not called", async () => {
        const reached: Array<Reached> = [];
        const db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const closing = db.close();
        const rejected = await reason(db.select(person));
        expect(rejected).toBeInstanceOf(SurrealConnectionUnavailableError);
        expect(rejected).toHaveProperty("reason", "closed");
        await closing;
        expect(reached).toEqual([]);
    });

    test("a call that the client never settles is interrupted once the wait is over", async () => {
        const db = await Facade.SurrealClient.connect(
            fakeLayer([], { select: () => Effect.never }),
        );
        const pending = reason(db.select(person));
        await db.close({ timeout: 5 });
        const rejected = await pending;
        expect(rejected).toBeInstanceOf(DOMException);
        expect(rejected).toHaveProperty("name", "AbortError");
    });

    test("close gives the same Promise again, and await using closes", async () => {
        const finalized: Array<string> = [];
        let kept: Facade.SurrealClient<never> | undefined;
        {
            await using db = await Facade.SurrealClient.connect(pendingLayer(finalized));
            kept = db;
            expect(db.close()).toBe(db.close());
        }
        expect(finalized).toEqual(["connection"]);
        await kept?.close();
        expect(finalized).toEqual(["connection"]);
    });
});

describe("decision 14: the client's streams are loops that end with it", () => {
    const rows = (ended: Array<string>, stream: Stream.Stream<number, SurrealQueryError>) =>
        fakeLayerWithAll([], {
            queryRows: () => stream.pipe(Stream.ensuring(Effect.sync(() => ended.push("ended")))),
        });

    test("a loop yields every row, then the scope closes", async () => {
        const ended: Array<string> = [];
        const closed: Array<string> = [];
        const values = Stream.unwrap(
            Effect.as(
                Effect.addFinalizer(() => Effect.sync(() => closed.push("closed"))),
                Stream.make(1, 2, 3),
            ),
        );
        await using db = await Facade.SurrealClient.connect(rows(ended, values));
        const seen: Array<unknown> = [];
        for await (const row of db.queryRows("SELECT * FROM person")) seen.push(row);
        expect(seen).toEqual([1, 2, 3]);
        expect(ended).toEqual(["ended"]);
        expect(closed).toEqual(["closed"]);
    });

    test("closing the client ends a loop that waits, and close does not hang", async () => {
        const ended: Array<string> = [];
        const started = Promise.withResolvers<void>();
        const waiting = Stream.fromEffect(Effect.sync(() => started.resolve())).pipe(
            Stream.drain,
            Stream.concat(Stream.never),
        );
        const db = await Facade.SurrealClient.connect(rows(ended, waiting));
        const iterator = db.queryRows("SELECT 1")[Symbol.asyncIterator]();
        const next = reason(iterator.next());
        await started.promise;
        await db.close();
        const rejected = await next;
        expect(rejected).toBeInstanceOf(DOMException);
        expect(rejected).toHaveProperty("name", "AbortError");
        expect(ended).toEqual(["ended"]);
        expect(await iterator.next()).toEqual({ done: true, value: undefined });
    });

    for (const [label, source, timeout] of [
        ["buffered", Stream.make(1, 2), undefined],
        ["waiting for the next chunk", Stream.concat(Stream.make(1), Stream.never), undefined],
        ["timed", Stream.concat(Stream.make(1), Stream.never), 5000],
    ] as const) {
        test(`a paused loop refuses the first pull after close and then ends (${label})`, async () => {
            const ended: string[] = [];
            const db = await Facade.SurrealClient.connect(rows(ended, source));
            const iter = db
                .queryRows("SELECT 1", timeout === undefined ? {} : { timeout })
                [Symbol.asyncIterator]();
            expect(await iter.next()).toEqual({ done: false, value: 1 });
            const closing = db.close();
            expect(db.close()).toBe(closing);
            await closing;
            const [first, later] = await Promise.all([reason(iter.next()), iter.next()]);
            expect(first).toBeInstanceOf(DOMException);
            expect(first).toHaveProperty("name", "AbortError");
            expect(Core.isSurrealError(first)).toBe(false);
            expect(later).toEqual({ done: true, value: undefined });
            expect(await iter.return?.()).toEqual(later);
            expect(ended).toEqual(["ended"]);
        });
    }

    test("a sent query stream keeps the transport's termination and delivery", async () => {
        const failure = new SurrealCallTerminatedError({
            method: "query_stream",
            reason: "closed",
        });
        const layer = fakeLayerWithAll([], {
            queryRows: () => Stream.concat(Stream.make(1), Stream.fail(failure)),
        });
        await using db = await Facade.SurrealClient.connect(layer);
        const iter = db.queryRows("SELECT 1")[Symbol.asyncIterator]();
        expect(await iter.next()).toEqual({ done: false, value: 1 });
        const error = await reason(iter.next());
        expect(error).toBe(failure);
        expect(Core.isSurrealError(error) && Core.deliveryOf(error)).toBe("outcome-unknown");
        expect(await iter.next()).toEqual({ done: true, value: undefined });
    });

    test("a paused loop preserves the caller's abort reason even when the client closes", async () => {
        const ended: string[] = [];
        const db = await Facade.SurrealClient.connect(rows(ended, Stream.make(1, 2)));
        const controller = new AbortController();
        const iter = db
            .queryRows("SELECT 1", { signal: controller.signal })
            [Symbol.asyncIterator]();
        expect(await iter.next()).toEqual({ done: false, value: 1 });
        const stop = new Error("caller cancelled");
        controller.abort(stop);
        await db.close();
        expect(await reason(iter.next())).toBe(stop);
        expect(await iter.next()).toEqual({ done: true, value: undefined });
        expect(ended).toEqual(["ended"]);
    });

    test("the loop deadline includes time paused between buffered rows", async () => {
        const ended: string[] = [];
        const layer = rows(ended, Stream.make(1, 2, 3)).pipe(Layer.provideMerge(TestClock.layer()));
        await using db = await Facade.SurrealClient.connect(layer);
        const iter = db.queryRows("SELECT 1", { timeout: 1000 })[Symbol.asyncIterator]();
        expect(await iter.next()).toEqual({ done: false, value: 1 });
        await db.runEffect(TestClock.adjust("999 millis"));
        expect(await iter.next()).toEqual({ done: false, value: 2 });
        await db.runEffect(TestClock.adjust("1 millis"));
        const elapsed = await reason(iter.next());
        expect(elapsed).toBeInstanceOf(DOMException);
        expect(elapsed).toHaveProperty("name", "TimeoutError");
        expect(await iter.next()).toEqual({ done: true, value: undefined });
        expect(ended).toEqual(["ended"]);
    });

    test("return on a paused loop wins over a post-close pull", async () => {
        const ended: string[] = [];
        const db = await Facade.SurrealClient.connect(rows(ended, Stream.make(1, 2)));
        const iter = db.queryRows("SELECT 1")[Symbol.asyncIterator]();
        await iter.next();
        await db.close();
        expect(await iter.return?.()).toEqual({ done: true, value: undefined });
        expect(await iter.next()).toEqual({ done: true, value: undefined });
        expect(ended).toEqual(["ended"]);
    });

    test("a loop started after closing rejects at once", async () => {
        const db = await Facade.SurrealClient.connect(rows([], Stream.make(1)));
        await db.close();
        const iterator = db.queryRows("SELECT 1")[Symbol.asyncIterator]();
        expect(await reason(iterator.next())).toBeInstanceOf(SurrealConnectionUnavailableError);
        expect(await iterator.next()).toEqual({ done: true, value: undefined });
    });

    test("the connection's states are a loop too", async () => {
        const db = await Facade.SurrealClient.connect(
            Layer.succeed(
                SurrealService,
                fakeConnection([], {}, Stream.make("connecting", "connected", "reconnecting")),
            ),
        );
        const states: Array<unknown> = [];
        for await (const state of db.statusChanges()) states.push(state);
        expect(states).toEqual(["connecting", "connected", "reconnecting"]);
        await db.close();
    });
});

describe("decision 14: a live query ends with its loop", () => {
    const liveLayer = (log: Array<string>, events: Stream.Stream<unknown>) =>
        fakeLayerWithAll([], {
            live: () =>
                Effect.acquireRelease(
                    Effect.sync(() => {
                        log.push("registered");
                        return {
                            id: { current: Effect.succeed("q1"), changes: Stream.make("q1") },
                            events,
                        };
                    }),
                    () => Effect.sync(() => log.push("killed")),
                ),
        });
    const event = (n: number) => ({
        action: "CREATE",
        id: new Core.RecordId("person", n),
        value: n,
    });

    test("the loop yields every event, and the query is killed when it ends", async () => {
        const log: Array<string> = [];
        await using db = await Facade.SurrealClient.connect(
            liveLayer(log, Stream.make(event(1), event(2))),
        );
        const live = await db.live(person);
        expect(await live.id()).toBe(Core.LiveQueryId("q1"));
        const seen: Array<unknown> = [];
        for await (const change of live) seen.push(change);
        expect(seen).toEqual([event(1), event(2)]);
        expect(log).toEqual(["registered", "killed"]);
        await live.kill();
        expect(log).toEqual(["registered", "killed"]);
    });

    test("breaking out of the loop kills the query", async () => {
        const log: Array<string> = [];
        await using db = await Facade.SurrealClient.connect(
            liveLayer(log, Stream.concat(Stream.make(event(1)), Stream.never)),
        );
        const live = await db.live(person);
        for await (const _ of live) break;
        expect(log).toEqual(["registered", "killed"]);
        const after: Array<unknown> = [];
        for await (const change of live) after.push(change);
        expect(after).toEqual([]);
    });

    test("an abort of the signal given to live kills the query", async () => {
        const log: Array<string> = [];
        await using db = await Facade.SurrealClient.connect(liveLayer(log, Stream.never));
        const controller = new AbortController();
        const live = await db.live(person, { signal: controller.signal });
        controller.abort();
        await live.kill();
        expect(log).toEqual(["registered", "killed"]);
    });

    /** A signal that counts the listeners on it. */
    const countingSignal = () => {
        const signal = new AbortController().signal;
        let listeners = 0;
        const add = signal.addEventListener.bind(signal);
        const remove = signal.removeEventListener.bind(signal);
        Object.defineProperty(signal, "addEventListener", {
            value: (...args: Parameters<AbortSignal["addEventListener"]>) => {
                listeners += 1;
                add(...args);
            },
        });
        Object.defineProperty(signal, "removeEventListener", {
            value: (...args: Parameters<AbortSignal["removeEventListener"]>) => {
                listeners -= 1;
                remove(...args);
            },
        });
        return { signal, listeners: () => listeners };
    };

    test("N22: closing the client removes the listener from the signal, without kill()", async () => {
        const log: Array<string> = [];
        const { signal, listeners } = countingSignal();
        const db = await Facade.SurrealClient.connect(liveLayer(log, Stream.never));
        await db.live(person, { signal });
        await db.live(person, { signal });
        expect(listeners()).toBe(2);
        await db.close();
        expect(listeners()).toBe(0);
    });

    test("N22: closing a session removes the listener from the signal, without kill()", async () => {
        const log: Array<string> = [];
        const { signal, listeners } = countingSignal();
        const live = () =>
            Effect.acquireRelease(
                Effect.succeed({
                    id: { current: Effect.succeed("q1"), changes: Stream.make("q1") },
                    events: Stream.never,
                }),
                () => Effect.sync(() => log.push("killed")),
            );
        await using db = await Facade.SurrealClient.connect(
            fakeLayerWithAll([], {
                newSession: () => Effect.succeed(fakeConnection([], { live })),
            }),
        );
        const session = await db.newSession();
        await session.live(person, { signal });
        expect(listeners()).toBe(1);
        await session.close();
        expect(listeners()).toBe(0);
        expect(log).toEqual(["killed"]);
    });

    test("closing the client kills the query", async () => {
        const log: Array<string> = [];
        const db = await Facade.SurrealClient.connect(liveLayer(log, Stream.never));
        await db.live(person);
        await db.close();
        expect(log).toEqual(["registered", "killed"]);
    });
});

describe("decision 14: sessions and transactions", () => {
    test("a session detaches when it closes, and when the client closes", async () => {
        const log: Array<string> = [];
        const session = (name: string) =>
            Effect.acquireRelease(
                Effect.sync(() => fakeConnection([])),
                () => Effect.sync(() => log.push(`detached ${name}`)),
            );
        let count = 0;
        const db = await Facade.SurrealClient.connect(
            fakeLayerWithAll([], {
                newSession: () => {
                    count += 1;
                    return session(`s${count}`);
                },
            }),
        );
        const first = await db.newSession();
        await db.newSession();
        await first.close();
        await first.close();
        expect(log).toEqual(["detached s1"]);
        await db.close();
        expect(log).toEqual(["detached s1", "detached s2"]);
    });

    /** A transaction that commits when its body succeeds and cancels otherwise. */
    const transactional = (log: Array<string>, tx: unknown) =>
        fakeLayerWithAll([], {
            withTransaction: (body) => {
                const run = body as (tx: unknown) => Effect.Effect<unknown, unknown>; // type assertion: the fake receives the facade's body untyped
                return Effect.sync(() => log.push("begin")).pipe(
                    Effect.andThen(Effect.suspend(() => run(tx))),
                    Effect.onExit((exit) =>
                        Effect.sync(() => log.push(exit._tag === "Success" ? "commit" : "cancel")),
                    ),
                );
            },
        });

    test("a body that resolves commits, and its calls run on the handle", async () => {
        const log: Array<string> = [];
        const inTx: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(
            transactional(log, fakeConnection(inTx)),
        );
        const result = await db.withTransaction(async (tx) => {
            await tx.create(person, { content: { name: "a" } });
            return "done";
        });
        expect(result).toBe("done");
        expect(log).toEqual(["begin", "commit"]);
        expect(inTx).toEqual([{ name: "create", args: [person, { content: { name: "a" } }] }]);
    });

    test("a body that rejects cancels, and the call rejects with the same value", async () => {
        const log: Array<string> = [];
        await using db = await Facade.SurrealClient.connect(transactional(log, fakeConnection([])));
        const thrown = new Error("no");
        expect(
            await reason(
                db.withTransaction(async () => {
                    throw thrown;
                }),
            ),
        ).toBe(thrown);
        const error = queryError("conflict");
        expect(
            await reason(
                db.withTransaction(async () => {
                    throw error;
                }),
            ),
        ).toBe(error);
        expect(log).toEqual(["begin", "cancel", "begin", "cancel"]);
    });

    test("an abort of the call aborts the body's signal and cancels", async () => {
        const log: Array<string> = [];
        await using db = await Facade.SurrealClient.connect(transactional(log, fakeConnection([])));
        const controller = new AbortController();
        const why = new Error("leave");
        const aborted = Promise.withResolvers<unknown>();
        const pending = reason(
            db.withTransaction(
                (_tx, signal) =>
                    new Promise<never>(() => {
                        signal.addEventListener("abort", () => aborted.resolve(signal.reason));
                        controller.abort(why);
                    }),
                { signal: controller.signal },
            ),
        );
        expect(await pending).toBe(why);
        await aborted.promise;
        expect(log).toEqual(["begin", "cancel"]);
    });

    /** What a library's statement makes of a server failure: an error of its own, the failure inside. */
    class Refused {
        readonly _tag = "Refused";
        constructor(readonly cause: unknown) {}
    }

    /**
     * The core over the scripted transport, whose server answers the first `conflicts` queries
     * of a transaction with a conflict, and a statement whose `classify` gives every server
     * failure the library's own error.
     */
    const conflicting = (conflicts: number, success: unknown = "answer") => {
        const methods: Array<string> = [];
        let queries = 0;
        const logged = (method: string) => () => {
            methods.push(method);
            return Effect.succeed(null);
        };
        const layer = Core.Surreal.layer().pipe(
            Layer.provideMerge(
                TestTransport.layer({
                    script: {
                        query: () => {
                            queries += 1;
                            return Effect.succeed([
                                queries <= conflicts
                                    ? {
                                          status: "ERR",
                                          time: "1ms",
                                          result: "conflict",
                                          kind: "Query",
                                          details: { kind: "TransactionConflict" },
                                      }
                                    : { status: "OK", time: "1ms", result: success },
                            ]);
                        },
                        commit: logged("commit"),
                        cancel: logged("cancel"),
                    },
                }),
            ),
        );
        const classified = Core.statement({
            text: "UPDATE a",
            bind: () => Core.ok({}),
            decode: (results) => Core.ok(results[0]),
            classify: (failure) => new Refused(failure),
        });
        return { methods, layer, classified };
    };

    test("decision 37: api::invoke retries a rejected transaction on a server conflict", async () => {
        const { methods, layer } = conflicting(1, { status: 200, body: 1 });
        await using db = await Facade.SurrealClient.connect(layer);
        const answer = await db.withTransaction((tx) => tx.api().post("/touch", { value: true }), {
            retryConflicts: Schedule.recurs(1),
        });
        expect(answer).toBe(1);
        expect(methods).toEqual(["cancel", "commit"]);
    });

    test("decision 37: an API response with status 409 and conflict details cannot authorize replay", async () => {
        const { methods, layer } = conflicting(0, {
            status: 409,
            body: { kind: "Query", details: { kind: "TransactionConflict" } },
        });
        await using db = await Facade.SurrealClient.connect(layer);
        const error = await reason(
            db.withTransaction((tx) => tx.api().get("/touch", { value: true }), {
                retryConflicts: Schedule.recurs(1),
            }),
        );
        expect(error).toBeInstanceOf(Core.SurrealUnsuccessfulApiError);
        expect(methods).toEqual(["cancel"]);
    });

    test("decision 37: a conflict that a statement's classify gave another error repeats the body, as in the core", async () => {
        const { methods, layer, classified } = conflicting(1);
        await using db = await Facade.SurrealClient.connect(layer);
        let bodies = 0;
        const answer = await db.withTransaction(
            async (tx) => {
                bodies += 1;
                return tx.execute(classified, []);
            },
            { retryConflicts: Schedule.recurs(2) },
        );
        expect(answer).toBe("answer");
        expect(bodies).toBe(2);
        expect(methods).toEqual(["cancel", "commit"]);
    });

    test("decision 37: when the schedule gives up, the call rejects with what classify gave, the same value", async () => {
        const { methods, layer, classified } = conflicting(5);
        await using db = await Facade.SurrealClient.connect(layer);
        const rejections: Array<unknown> = [];
        const rejected = await reason(
            db.withTransaction(
                (tx) =>
                    tx.execute(classified, []).catch((thrown: unknown) => {
                        rejections.push(thrown);
                        throw thrown;
                    }),
                { retryConflicts: Schedule.recurs(1) },
            ),
        );
        expect(rejected).toBeInstanceOf(Refused);
        expect(rejections).toHaveLength(2);
        expect(rejected).toBe(rejections[1]);
        expect(methods).toEqual(["cancel", "cancel"]);
    });

    test("decision 37: an error the body throws of its own, with no conflict behind it, is not repeated", async () => {
        const { methods, layer } = conflicting(0);
        await using db = await Facade.SurrealClient.connect(layer);
        let bodies = 0;
        const own = new Refused("the body's");
        const rejected = await reason(
            db.withTransaction(
                async () => {
                    bodies += 1;
                    throw own;
                },
                { retryConflicts: Schedule.recurs(2) },
            ),
        );
        expect(rejected).toBe(own);
        expect(bodies).toBe(1);
        expect(methods).toEqual(["cancel"]);
    });
});

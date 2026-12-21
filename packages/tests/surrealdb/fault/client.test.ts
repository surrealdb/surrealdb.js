/**
 * Fault tests of check 5 through the whole client: `Surreal.layer` over the scripted transport of
 * `surrealdb/testing`, under a test clock. The machine, the transport and the client's live
 * stream each have their own test of the same property; this one asks it of the client as a
 * caller sees it.
 *
 * - 500 live events are buffered and then the server kills the query: every event is delivered,
 *   in order, and only then does the stream end, with `killed`.
 * - After the client's scope closes nothing of a live query runs: the reader's stream has ended,
 *   nothing more is sent however long the clock runs, and a notification that arrives after it is
 *   read by no one.
 */
import { describe, expect, test } from "bun:test";
import { type LiveEvent, LiveQueryId, Surreal, SurrealLiveClosedError } from "@surrealdb/effect";
import { layer, type Script, TestTransport } from "@surrealdb/effect/testing";
import { RecordId, Table, Uuid } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

const uuid = new Uuid("0189c2a4-7c34-7000-8000-000000000001");
const id = LiveQueryId(uuid.toString());
const person = new Table("person");

/** Answers a `LIVE SELECT` with the query's id, and every other statement with `null`. */
const script: Script = {
    query: (call) =>
        Effect.succeed([
            {
                status: "OK",
                result: String(call.params[0]).startsWith("LIVE SELECT") ? uuid : null,
            },
        ]),
};

/** The client over the scripted transport, with its controls beside it. */
const client = Layer.provideMerge(Surreal.layer(), layer({ script }));

/** Lets forked fibers run up to their next wait. */
const settle = Effect.gen(function* () {
    for (let turn = 0; turn < 32; turn++) yield* Effect.yieldNow;
});

const created = (n: number) => ({
    action: "CREATE" as const,
    record: new RecordId("person", n),
    value: { n },
});

/** Every event a stream gives, and how it ended. */
const drain = <A, E>(events: Stream.Stream<A, E>) =>
    Effect.gen(function* () {
        const seen: Array<A> = [];
        const end = yield* Effect.exit(
            Stream.runForEach(events, (event) => Effect.sync(() => seen.push(event))),
        );
        return { seen, end };
    });

const reasonOf = (exit: Exit.Exit<unknown, unknown>): string | undefined => {
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" && found.value instanceof SurrealLiveClosedError
        ? found.value.reason
        : undefined;
};

const idOf = (event: LiveEvent<unknown>): unknown => (event.action === "GAP" ? "gap" : event.id.id);

const kills = (received: ReadonlyArray<{ readonly call: { readonly params: unknown } }>) =>
    received.filter(
        (each) => Array.isArray(each.call.params) && String(each.call.params[0]).startsWith("KILL"),
    );

describe("check 5, through the client", () => {
    test("500 buffered live events followed by a kill: all 500 are delivered, in order, then the end", async () => {
        const outcome = await Effect.runPromise(
            Effect.scoped(
                Effect.provide(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const controls = yield* TestTransport;
                        const handle = yield* db.live(person);
                        // The server sends 500 events and then ends the query, before anything
                        // is read.
                        for (let n = 0; n < 500; n++) yield* controls.notify(id, created(n));
                        yield* controls.kill(id);
                        yield* settle;
                        const drained = yield* drain(handle.events);
                        return { ...drained, received: yield* controls.received };
                    }),
                    Layer.merge(client, TestClock.layer()),
                ),
            ),
        );
        expect(outcome.seen.map(idOf)).toStrictEqual(Array.from({ length: 500 }, (_, n) => n));
        expect(reasonOf(outcome.end)).toBe("killed");
        // The server ended the query, so the client has nothing to kill.
        expect(kills(outcome.received)).toHaveLength(0);
    });

    test("after the client closes no live fiber is left: the reader has ended, and nothing more is sent or read", async () => {
        const outcome = await Effect.runPromise(
            Effect.scoped(
                Effect.provide(
                    Effect.gen(function* () {
                        const clientScope = yield* Scope.make();
                        const context = yield* Layer.buildWithScope(client, clientScope);
                        const controls = Context.get(context, TestTransport);
                        // A reader that would read for ever, in a scope of its own, outside the
                        // client's.
                        const reader = yield* Effect.forkScoped(
                            Effect.provide(
                                Effect.scoped(
                                    Effect.gen(function* () {
                                        const db = yield* Surreal;
                                        const handle = yield* db.live(person);
                                        return yield* drain(handle.events);
                                    }),
                                ),
                                context,
                            ),
                        );
                        yield* settle;
                        yield* controls.notify(id, created(1));
                        yield* settle;
                        const before = (yield* controls.received).length;
                        yield* Scope.close(clientScope, Exit.void);
                        yield* settle;
                        const ended = reader.pollUnsafe();
                        yield* TestClock.adjust("1 day");
                        yield* controls.notify(id, created(2));
                        yield* settle;
                        return {
                            ended,
                            before,
                            after: (yield* controls.received).length,
                            drained: yield* Fiber.join(reader),
                        };
                    }),
                    TestClock.layer(),
                ),
            ),
        );
        // The reader's stream ended when the client closed: its fiber was done before any time
        // passed, it was given the one event sent while the client was open, and its stream
        // ended with `disconnected`, the one reason a stream gives for its connection ending.
        expect(outcome.ended).toBeDefined();
        expect(outcome.drained.seen.map(idOf)).toStrictEqual([1]);
        expect(reasonOf(outcome.drained.end)).toBe("disconnected");
        // Nothing was sent after the client closed, not even with a day on the clock.
        expect(outcome.after).toBe(outcome.before);
    });
});

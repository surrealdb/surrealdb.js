/**
 * Live notifications (`packages/connection/src/live.ts`): routing by id, staging, the bounded
 * buffer and its three policies, and the end reported after what is buffered. What a type proves
 * is in `typecheck/machine/live.ts`.
 */
import { describe, expect, test } from "bun:test";
import type { LiveQueryId } from "@surrealdb/connection";
import * as Sqon from "@surrealdb/sqon";
import fc from "fast-check";
import type { LiveNotification } from "../../../../connection/src/frames.ts";
import {
    type BufferPolicy,
    bufferPolicy,
    defaultPolicy,
    type LiveEnd,
    type LiveEvent,
    type LiveRouter,
    type LiveStep,
    type Overflow,
    openLive,
    type Pull,
} from "../../../../connection/src/live.ts";

// type assertion: a test names the server's id of a live query as the text it is
const queryId = (n: number): LiveQueryId =>
    `00000000-0000-7000-8000-00000000000${n}` as LiveQueryId;

const record = new Sqon.RecordId("person", 1);
const event = (id: LiveQueryId, value: number): LiveEvent => ({
    queryId: id,
    action: "CREATE",
    record,
    value,
});
const killed = (id: LiveQueryId): LiveNotification => ({ queryId: id, action: "KILLED" });

const policy = <const O extends Overflow>(capacity: number, overflow: O): BufferPolicy<O> => {
    const made = bufferPolicy(capacity, overflow);
    if (made === undefined) throw new Error("no policy");
    return made;
};

const commandsOf = (step: LiveStep) => (step.accepted ? step.commands : []);

/** Every pull until the end, or until nothing is buffered. */
const drain = (router: LiveRouter, id: LiveQueryId): ReadonlyArray<Pull> => {
    const out: Array<Pull> = [];
    for (;;) {
        const pulled = router.pull(id);
        out.push(pulled);
        if (pulled.kind !== "events") return out;
    }
};

const values = (pulls: ReadonlyArray<Pull>): ReadonlyArray<unknown> =>
    pulls.flatMap((pulled) =>
        pulled.kind === "events" ? pulled.events.map((each) => each.value) : [],
    );

describe("policies", () => {
    test("a capacity is a positive whole number", () => {
        const capacity = (n: number) => bufferPolicy(n, "fail");
        for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60])
            expect(capacity(bad)).toBeUndefined();
        expect(capacity(1)?.capacity).toBe(1);
        expect(defaultPolicy()).toMatchObject({ capacity: 1024, overflow: "fail" });
    });
});

describe("live", () => {
    const a = queryId(1);
    const b = queryId(2);

    test("500 buffered events followed by a kill are all delivered, then the end", () => {
        const router = openLive();
        router.subscribe(a, defaultPolicy());
        const woken = Array.from({ length: 500 }, (_, at) =>
            commandsOf(router.deliver(event(a, at))),
        ).flat();
        // The reader is woken once for every notification before it pulls.
        expect(woken).toEqual([{ kind: "live-ready", id: a }]);
        expect(commandsOf(router.deliver(killed(a)))).toEqual([]);
        const pulls = drain(router, a);
        expect(values(pulls)).toEqual(Array.from({ length: 500 }, (_, at) => at));
        expect(pulls.at(-1)).toEqual({ kind: "end", reason: "killed", dropped: 0 });
        expect(router.pull(a)).toEqual({ kind: "unknown" });
    });

    test("notifications that come before the id is known are staged and delivered", () => {
        const router = openLive();
        router.deliver(event(a, 1));
        router.deliver(event(b, 9));
        router.deliver(event(a, 2));
        expect(commandsOf(router.subscribe(a, defaultPolicy()))).toEqual([
            { kind: "live-ready", id: a },
        ]);
        router.deliver(event(a, 3));
        expect(values(drain(router, a))).toEqual([1, 2, 3]);
    });

    test("a query killed before its reader came is ended for it after what was staged", () => {
        const router = openLive();
        router.deliver(event(a, 1));
        router.deliver(killed(a));
        router.deliver(event(a, 2));
        router.subscribe(a, defaultPolicy());
        const pulls = drain(router, a);
        expect(values(pulls)).toEqual([1]);
        expect(pulls.at(-1)).toMatchObject({ kind: "end", reason: "killed" });
    });

    test("under `fail` a full buffer ends the stream after what it holds", () => {
        const router = openLive();
        router.subscribe(a, policy(2, "fail"));
        for (const at of [1, 2, 3, 4]) router.deliver(event(a, at));
        const pulls = drain(router, a);
        expect(values(pulls)).toEqual([1, 2]);
        expect(pulls.at(-1)).toEqual({ kind: "end", reason: "overflow", dropped: 0 });
    });

    test("under `sliding` the oldest go, and under `dropping` the newest, and both are counted", () => {
        const slide = openLive();
        slide.subscribe(a, policy(2, "sliding"));
        for (const at of [1, 2, 3, 4]) slide.deliver(event(a, at));
        expect(slide.pull(a)).toMatchObject({ kind: "events", dropped: 2 });
        const drop = openLive();
        drop.subscribe(a, policy(2, "dropping"));
        for (const at of [1, 2, 3, 4]) drop.deliver(event(a, at));
        const pulled = drop.pull(a);
        expect(pulled).toMatchObject({ kind: "events", dropped: 2 });
        expect(values([pulled])).toEqual([1, 2]);
    });

    test("what staging dropped fails a reader under `fail`", () => {
        const router = openLive({ staging: policy(2, "sliding") });
        for (const at of [1, 2, 3]) router.deliver(event(a, at));
        router.subscribe(a, defaultPolicy());
        const pulls = drain(router, a);
        expect(values(pulls)).toEqual([2, 3]);
        expect(pulls.at(-1)).toMatchObject({ kind: "end", reason: "overflow" });
    });

    test("the socket ending tells every reader after what it buffered, and stops staging", () => {
        const router = openLive();
        router.subscribe(a, defaultPolicy());
        router.subscribe(b, defaultPolicy());
        router.deliver(event(a, 1));
        // The reader of `a` was woken by its event and has not pulled, so it is not woken again.
        expect(commandsOf(router.end())).toEqual([{ kind: "live-ready", id: b }]);
        expect(router.deliver(event(a, 2))).toEqual({ accepted: false, ignored: "ended" });
        const pulls = drain(router, a);
        expect(values(pulls)).toEqual([1]);
        expect(pulls.at(-1)).toMatchObject({ kind: "end", reason: "disconnected" });
        expect(router.pull(b)).toMatchObject({ kind: "end", reason: "disconnected" });
    });

    test("a reader that leaves after the socket ended is forgotten, so the router is idle", () => {
        const router = openLive();
        router.subscribe(a, defaultPolicy());
        router.subscribe(b, defaultPolicy());
        router.deliver(event(a, 1));
        router.end();
        expect(router.idle).toBe(false);
        expect(router.leave(a)).toEqual({ accepted: true, commands: [] });
        expect(router.pull(a)).toEqual({ kind: "unknown" });
        expect(router.leave(a)).toEqual({ accepted: false, ignored: "ended" });
        expect(router.pull(b)).toMatchObject({ kind: "end", reason: "disconnected" });
        expect(router.idle).toBe(true);
    });

    test("after a reader leaves, its query's notifications are discarded until it is killed", () => {
        const router = openLive();
        router.subscribe(a, defaultPolicy());
        router.deliver(event(a, 1));
        router.leave(a);
        expect(router.deliver(event(a, 2))).toEqual({ accepted: false, ignored: "left" });
        expect(router.deliver(killed(a))).toEqual({ accepted: false, ignored: "left" });
        // Once killed, the id is staged again like any other.
        expect(router.deliver(event(a, 3))).toEqual({ accepted: true, commands: [] });
    });

    test("the ids staged are bounded too, and a reader of an id forgotten is told of its loss", () => {
        const router = openLive({ staging: policy(4, "sliding") });
        for (let at = 0; at < 6; at++) router.deliver(event(queryId(at), at));
        // The id staged longest was forgotten with what it held. Under `fail` its reader's
        // stream ends with `overflow`: nothing is lost silently.
        expect(router.subscribe(queryId(0), defaultPolicy())).toEqual({
            accepted: true,
            commands: [{ kind: "live-ready", id: queryId(0) }],
        });
        expect(router.pull(queryId(0))).toEqual({ kind: "end", reason: "overflow", dropped: 0 });
        // Under `sliding` it is woken and counts the loss.
        router.subscribe(queryId(1), policy(4, "sliding"));
        expect(router.pull(queryId(1))).toEqual({ kind: "empty", dropped: 1 });
        router.subscribe(queryId(5), defaultPolicy());
        expect(values(drain(router, queryId(5)))).toEqual([5]);
    });

    test("an id forgotten and staged again keeps the count of what it lost, and its end", () => {
        const router = openLive({ staging: policy(2, "sliding") });
        router.deliver(event(queryId(0), 0));
        router.deliver(killed(queryId(0)));
        router.deliver(event(queryId(1), 1));
        router.deliver(event(queryId(2), 2));
        router.subscribe(queryId(0), policy(4, "dropping"));
        expect(router.pull(queryId(0))).toEqual({ kind: "end", reason: "killed", dropped: 1 });
        router.deliver(event(queryId(3), 3));
        // Forgotten while staged, then staged again with one more.
        router.deliver(event(queryId(1), 5));
        router.subscribe(queryId(1), policy(4, "sliding"));
        const pulled = router.pull(queryId(1));
        expect(pulled).toMatchObject({ kind: "events", dropped: 1 });
        expect(values([pulled])).toEqual([5]);
    });

    test("the counts of forgotten ids are bounded: one forgotten that long ago is not told", () => {
        const router = openLive({ staging: policy(2, "sliding") });
        // Ids 0 to 4 are forgotten in turn; only the counts of the last two are kept.
        for (let at = 0; at < 7; at++) router.deliver(event(queryId(at), at));
        router.subscribe(queryId(0), policy(4, "sliding"));
        expect(router.pull(queryId(0))).toEqual({ kind: "empty", dropped: 0 });
        router.subscribe(queryId(4), policy(4, "sliding"));
        expect(router.pull(queryId(4))).toEqual({ kind: "empty", dropped: 1 });
    });
});

describe("the property", () => {
    type Act =
        | { readonly do: "deliver"; readonly pick: number }
        | { readonly do: "kill"; readonly pick: number }
        | {
              readonly do: "subscribe";
              readonly pick: number;
              readonly capacity: number;
              readonly overflow: Overflow;
          }
        | { readonly do: "pull"; readonly pick: number }
        | { readonly do: "leave"; readonly pick: number }
        | { readonly do: "end" };
    const act: fc.Arbitrary<Act> = fc.oneof(
        {
            weight: 10,
            arbitrary: fc.record({ do: fc.constant("deliver" as const), pick: fc.nat(2) }),
        },
        { weight: 1, arbitrary: fc.record({ do: fc.constant("kill" as const), pick: fc.nat(2) }) },
        {
            weight: 2,
            arbitrary: fc.record({
                do: fc.constant("subscribe" as const),
                pick: fc.nat(2),
                capacity: fc.integer({ min: 1, max: 6 }),
                overflow: fc.constantFrom<Overflow>("fail", "sliding", "dropping"),
            }),
        },
        { weight: 4, arbitrary: fc.record({ do: fc.constant("pull" as const), pick: fc.nat(2) }) },
        { weight: 1, arbitrary: fc.record({ do: fc.constant("leave" as const), pick: fc.nat(2) }) },
    );
    const acts = fc
        .tuple(fc.array(act, { minLength: 10, maxLength: 80, size: "max" }), fc.boolean())
        .map(([some, ends]): ReadonlyArray<Act> => (ends ? [...some, { do: "end" }] : some));

    /**
     * Across random sequences: a reader gets what was sent for its id, in order, with no event
     * twice; what it misses is counted, or, under `fail`, ends its stream with `overflow`; no
     * pull is larger than its bound; the end comes once and only when nothing is buffered; and a
     * reader that is woken has something to pull.
     */
    // With a staging bound of 8 no id is forgotten; with 2, and three ids, ids are forgotten and
    // their counts kept, so every event is still got or counted as dropped.
    test.each([8, 2])(
        "each reader gets its own events in order, within its bound, and the end last, with %i ids staged",
        (stagedIds) => {
            let pulled = 0;
            fc.assert(
                fc.property(acts, (sequence) => {
                    const router = openLive({ staging: policy(stagedIds, "sliding") });
                    const ids = [queryId(0), queryId(1), queryId(2)];
                    interface Model {
                        readonly capacity: number;
                        readonly overflow: Overflow;
                        /** The values sent for this id since the reader came, staged ones first. */
                        readonly sent: Array<number>;
                        readonly got: Array<number>;
                        dropped: number;
                        woken: boolean;
                    }
                    const readers = new Map<LiveQueryId, Model>();
                    /** What was sent for each id with no reader, so a reader that comes can be checked. */
                    const staged = new Map<LiveQueryId, Array<number>>();
                    /** Ids killed while no reader had them: what comes for them after is not staged. */
                    const killedStaged = new Set<LiveQueryId>();
                    let next = 0;
                    /**
                     * What a reader got is what was sent for its id, in order, none twice. Under
                     * `sliding` and `dropping` every event sent was got or counted as dropped. Under
                     * `fail` nothing is dropped: the reader got every event, unless its stream ended
                     * with `overflow`.
                     */
                    const verify = (reader: Model, reason: LiveEnd | undefined): void => {
                        let at = 0;
                        for (const value of reader.got) {
                            while (at < reader.sent.length && reader.sent[at] !== value) at++;
                            expect(at).toBeLessThan(reader.sent.length);
                            at++;
                        }
                        if (reader.overflow === "fail") {
                            expect(reader.dropped).toBe(0);
                            if (reason !== "overflow") expect(reader.got).toEqual(reader.sent);
                        } else {
                            expect(reason).not.toBe("overflow");
                            expect(reader.got.length + reader.dropped).toBe(reader.sent.length);
                        }
                    };
                    const wake = (step: LiveStep) => {
                        for (const command of commandsOf(step)) {
                            const reader = readers.get(command.id);
                            expect(reader).toBeDefined();
                            if (reader === undefined) continue;
                            expect(reader.woken).toBe(false);
                            reader.woken = true;
                        }
                    };
                    for (const step of sequence) {
                        const id = step.do === "end" ? undefined : ids[step.pick];
                        switch (step.do) {
                            case "deliver": {
                                if (id === undefined) return;
                                const value = next++;
                                const result = router.deliver(event(id, value));
                                wake(result);
                                const reader = readers.get(id);
                                if (result.accepted && reader !== undefined)
                                    reader.sent.push(value);
                                else if (result.accepted && !killedStaged.has(id))
                                    staged.set(id, [...(staged.get(id) ?? []), value]);
                                break;
                            }
                            case "kill": {
                                if (id === undefined) return;
                                const result = router.deliver(killed(id));
                                wake(result);
                                if (result.accepted && !readers.has(id)) killedStaged.add(id);
                                break;
                            }
                            case "subscribe": {
                                if (id === undefined) return;
                                const result = router.subscribe(
                                    id,
                                    policy(step.capacity, step.overflow),
                                );
                                if (!result.accepted) break;
                                expect(readers.has(id)).toBe(false);
                                readers.set(id, {
                                    capacity: step.capacity,
                                    overflow: step.overflow,
                                    sent: staged.get(id) ?? [],
                                    got: [],
                                    dropped: 0,
                                    woken: false,
                                });
                                staged.delete(id);
                                killedStaged.delete(id);
                                wake(result);
                                break;
                            }
                            case "pull": {
                                if (id === undefined) return;
                                const reader = readers.get(id);
                                const result = router.pull(id);
                                if (reader === undefined) {
                                    expect(result).toEqual({ kind: "unknown" });
                                    break;
                                }
                                // A reader that was woken has something to take: events, the end, or
                                // at least word of a loss.
                                if (reader.woken)
                                    expect(result.kind !== "empty" || result.dropped > 0).toBe(
                                        true,
                                    );
                                reader.woken = false;
                                if (result.kind === "events") {
                                    pulled += result.events.length;
                                    expect(result.events.length).toBeLessThanOrEqual(
                                        reader.capacity,
                                    );
                                    for (const each of result.events) {
                                        expect(each.queryId).toBe(id);
                                        if (typeof each.value === "number")
                                            reader.got.push(each.value);
                                    }
                                    reader.dropped += result.dropped;
                                } else if (result.kind === "end") {
                                    reader.dropped += result.dropped;
                                    readers.delete(id);
                                    verify(reader, result.reason);
                                } else if (result.kind === "empty") {
                                    reader.dropped += result.dropped;
                                }
                                break;
                            }
                            case "leave":
                                if (id === undefined) return;
                                if (router.leave(id).accepted) {
                                    expect(readers.has(id)).toBe(true);
                                    readers.delete(id);
                                }
                                break;
                            case "end":
                                wake(router.end());
                                break;
                        }
                    }
                    // Draining every reader that is left ends each once, after its events, with no
                    // event it was not sent and none twice.
                    for (const [id, reader] of [...readers]) {
                        const pulls = drain(router, id);
                        for (const each of pulls)
                            if (each.kind !== "unknown") reader.dropped += each.dropped;
                        for (const value of values(pulls))
                            if (typeof value === "number") reader.got.push(value);
                        const last = pulls.at(-1);
                        if (last?.kind === "end") {
                            expect(router.pull(id)).toEqual({ kind: "unknown" });
                            verify(reader, last.reason);
                        } else {
                            expect(last?.kind).toBe("empty");
                            verify(reader, undefined);
                        }
                    }
                }),
                // The seed is fixed, as for every property of the connection: see `whole.test.ts`.
                { numRuns: 2000, seed: 31 },
            );
            expect(pulled).toBeGreaterThan(5_000);
        },
    );
});

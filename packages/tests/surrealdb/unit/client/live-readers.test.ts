/**
 * Review findings F18 and F19: what each reader of a live query's events is given.
 *
 * - F18: a restart's `GAP` was put in the lossy buffer, so under `sliding` or `dropping` it could
 *   be lost, and a reader saw events from both sides of a reconnect with nothing between. The mark
 *   is now given by the reader, before the first event of the new registration.
 * - F19: two readers of one `handle.events` shared one buffer and split the events. As each
 *   iterator of 2.2.2 was, every reader is now given every event from when it began to read; the
 *   first is given what came before anyone read.
 */
import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Fiber, Stream } from "effect";
import { LiveQueryId } from "../../../../sdk/src/Brand.ts";
import type { LiveEvent } from "../../../../sdk/src/Live.ts";
import type { LiveNotification } from "../../../../sdk/src/transport/Transport.ts";
import { closed, created, person, setup, thenEnd } from "./live-fakes.ts";

const idOf = (event: LiveEvent<unknown>): unknown => (event.action === "GAP" ? "GAP" : event.id.id);
const take = <A, E, R>(events: Stream.Stream<LiveEvent<A>, E, R>, n: number) =>
    Effect.map(Stream.runCollect(Stream.take(events, n)), (all) => Array.from(all, idOf));

/** A second registration that says when it began, and gives `notifications` once released. */
const later = (
    restarted: Deferred.Deferred<void>,
    release: Deferred.Deferred<void>,
    notifications: ReadonlyArray<LiveNotification>,
) =>
    Stream.unwrap(
        Effect.andThen(
            Deferred.succeed(restarted, undefined),
            Effect.as(Deferred.await(release), thenEnd(notifications, "open")),
        ),
    );

describe("F18: the first event after a restart follows a GAP, whatever the buffer drops", () => {
    test("sliding, capacity 1, an event unread at the drop: the GAP is not slid out", async () => {
        const seen = await Effect.runPromise(
            Effect.gen(function* () {
                const restarted = yield* Deferred.make<void>();
                const release = yield* Deferred.make<void>();
                const { operations, provide } = setup([
                    thenEnd([created(1)], closed("disconnected")),
                    later(restarted, release, [created(2)]),
                ]);
                return yield* provide(
                    Effect.gen(function* () {
                        const handle = yield* operations.live(person, {
                            restart: true,
                            buffer: { capacity: 1, strategy: "sliding" },
                        });
                        yield* Deferred.await(restarted);
                        yield* Deferred.succeed(release, undefined);
                        yield* Effect.yieldNow;
                        return yield* take(handle.events, 2);
                    }),
                );
            }),
        );
        // Before the fix: [2], with no GAP.
        expect(seen).toStrictEqual(["GAP", 2]);
    });

    test("dropping, capacity 1, an event unread at the drop: the GAP is not dropped", async () => {
        const seen = await Effect.runPromise(
            Effect.gen(function* () {
                const restarted = yield* Deferred.make<void>();
                const release = yield* Deferred.make<void>();
                const { operations, provide } = setup([
                    thenEnd([created(1)], closed("disconnected")),
                    later(restarted, release, [created(2)]),
                ]);
                return yield* provide(
                    Effect.gen(function* () {
                        const handle = yield* operations.live(person, {
                            restart: true,
                            buffer: { capacity: 1, strategy: "dropping" },
                        });
                        yield* Deferred.await(restarted);
                        const reader = yield* Effect.forkScoped(take(handle.events, 3), {
                            startImmediately: true,
                        });
                        yield* Effect.yieldNow;
                        yield* Deferred.succeed(release, undefined);
                        return yield* Fiber.join(reader);
                    }),
                );
            }),
        );
        // Before the fix: 1, then 2, with no GAP.
        expect(seen).toStrictEqual([1, "GAP", 2]);
    });

    test("a reader that begins after a restart is given no GAP for a loss it did not see", async () => {
        const seen = await Effect.runPromise(
            Effect.gen(function* () {
                const restarted = yield* Deferred.make<void>();
                const release = yield* Deferred.make<void>();
                const { operations, provide } = setup([
                    thenEnd([created(1)], closed("disconnected")),
                    later(restarted, release, [created(2)]),
                ]);
                return yield* provide(
                    Effect.gen(function* () {
                        const handle = yield* operations.live(person, { restart: true });
                        yield* Deferred.await(restarted);
                        const first = yield* take(handle.events, 1);
                        const second = yield* Effect.forkScoped(take(handle.events, 1), {
                            startImmediately: true,
                        });
                        yield* Effect.yieldNow;
                        yield* Deferred.succeed(release, undefined);
                        return { first, second: yield* Fiber.join(second) };
                    }),
                );
            }),
        );
        expect(seen).toStrictEqual({ first: [1], second: [2] });
    });
});

describe("F19: every reader is given every event, as each iterator of 2.2.2 was", () => {
    const twoReaders = async (attached: boolean) => {
        const release = Effect.runSync(Deferred.make<void>());
        const six = [1, 2, 3, 4, 5, 6].map(created);
        const { operations, provide } = setup([
            Stream.unwrap(Effect.as(Deferred.await(release), thenEnd(six, "open"))),
        ]);
        const seen = await Effect.runPromise(
            provide(
                Effect.gen(function* () {
                    const handle = yield* attached
                        ? operations.liveOf(LiveQueryId("018f0f4e-0000-7000-8000-0000000000aa"))
                        : operations.live(person);
                    const a = yield* Effect.forkScoped(take(handle.events, 6), {
                        startImmediately: true,
                    });
                    const b = yield* Effect.forkScoped(take(handle.events, 6), {
                        startImmediately: true,
                    });
                    yield* Effect.yieldNow;
                    yield* Deferred.succeed(release, undefined);
                    return { a: yield* Fiber.join(a), b: yield* Fiber.join(b) };
                }),
            ),
        );
        expect(seen).toStrictEqual({ a: [1, 2, 3, 4, 5, 6], b: [1, 2, 3, 4, 5, 6] });
    };
    test("two readers each get all six events", () => twoReaders(false));
    test("two readers of an attached query each get all six events", () => twoReaders(true));

    test("the first reader is given what came before anyone read; a later one, what comes after", async () => {
        const release = Effect.runSync(Deferred.make<void>());
        const { operations, provide } = setup([
            Stream.concat(
                Stream.make(created(1)),
                Stream.unwrap(Effect.as(Deferred.await(release), thenEnd([created(2)], "open"))),
            ),
        ]);
        const seen = await Effect.runPromise(
            provide(
                Effect.gen(function* () {
                    const handle = yield* operations.live(person);
                    yield* Effect.yieldNow;
                    const a = yield* Effect.forkScoped(take(handle.events, 2), {
                        startImmediately: true,
                    });
                    yield* Effect.yieldNow;
                    const b = yield* Effect.forkScoped(take(handle.events, 1), {
                        startImmediately: true,
                    });
                    yield* Effect.yieldNow;
                    yield* Deferred.succeed(release, undefined);
                    return { a: yield* Fiber.join(a), b: yield* Fiber.join(b) };
                }),
            ),
        );
        expect(seen).toStrictEqual({ a: [1, 2], b: [2] });
    });

    test("a reader that stopped holds nothing, so under fail it cannot overflow the others", async () => {
        const second = Effect.runSync(Deferred.make<void>());
        const third = Effect.runSync(Deferred.make<void>());
        const fourth = Effect.runSync(Deferred.make<void>());
        const after = (gate: Deferred.Deferred<void>, n: number) =>
            Stream.unwrap(Effect.as(Deferred.await(gate), Stream.make(created(n))));
        const { operations, provide } = setup([
            Stream.concat(
                Stream.concat(Stream.make(created(1)), after(second, 2)),
                Stream.concat(after(third, 3), Stream.concat(after(fourth, 4), Stream.never)),
            ),
        ]);
        const seen = await Effect.runPromise(
            provide(
                Effect.gen(function* () {
                    const handle = yield* operations.live(person, {
                        buffer: { capacity: 1, strategy: "fail" },
                    });
                    // Reads one, then stops: a buffer kept for it would be full after the next.
                    const stopped = yield* take(handle.events, 1);
                    const reader = yield* Effect.forkScoped(
                        Stream.runCollect(
                            Stream.take(
                                Stream.tap(handle.events, (event) =>
                                    Deferred.succeed(idOf(event) === 2 ? third : fourth, undefined),
                                ),
                                3,
                            ),
                        ),
                        { startImmediately: true },
                    );
                    yield* Effect.yieldNow;
                    yield* Deferred.succeed(second, undefined);
                    const read = yield* Fiber.join(reader);
                    return { stopped, reader: Array.from(read, idOf) };
                }),
            ),
        );
        expect(seen).toStrictEqual({ stopped: [1], reader: [2, 3, 4] });
    });

    test("a reader that begins after the end is given the end", async () => {
        const { operations, provide } = setup([thenEnd([created(1)], closed("killed"))]);
        const ends = await Effect.runPromise(
            provide(
                Effect.gen(function* () {
                    const handle = yield* operations.live(person);
                    const first = yield* Effect.flip(Stream.runDrain(handle.events));
                    const second = yield* Effect.flip(Stream.runDrain(handle.events));
                    return [first.reason, second.reason];
                }),
            ),
        );
        expect(ends).toStrictEqual(["killed", "killed"]);
    });
});

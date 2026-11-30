/**
 * Review finding B-R11: after a live query restarted, its reader was told of the gap only when a
 * later event arrived. On a quiet table it was never told, and when the query ended first the
 * stream ended with no `GAP`. A restart now wakes every reader with its `GAP`, and an owed `GAP`
 * is given before the end.
 */
import { describe, expect, test } from "bun:test";
import { Effect, Fiber, Stream } from "effect";
import * as TestClock from "effect/testing/TestClock";
import type { LiveEvent } from "../../../../sdk/src/Live.ts";
import { closed, created, drain, person, setup, thenEnd } from "./live-fakes.ts";

const idOf = (event: LiveEvent<unknown>): unknown => (event.action === "GAP" ? "GAP" : event.id.id);

describe("B-R11: a restarted live query gives its GAP at once, and before its end", () => {
    test("a restart onto a quiet query gives the GAP without waiting for another event", async () => {
        const seen = await Effect.runPromise(
            Effect.gen(function* () {
                const { operations, provide } = setup([
                    thenEnd([created(1)], closed("disconnected")),
                    thenEnd([], "open"),
                ]);
                return yield* provide(
                    Effect.gen(function* () {
                        const handle = yield* operations.live(person, { restart: true });
                        const reader = yield* Effect.forkScoped(
                            Effect.timeoutOrElse(
                                Effect.map(
                                    Stream.runCollect(Stream.take(handle.events, 2)),
                                    (all): ReadonlyArray<unknown> => Array.from(all, idOf),
                                ),
                                {
                                    duration: "1 second",
                                    orElse: () => Effect.succeed(["still waiting"]),
                                },
                            ),
                            { startImmediately: true },
                        );
                        yield* TestClock.adjust("2 seconds");
                        return yield* Fiber.join(reader);
                    }),
                );
            }).pipe(Effect.provide(TestClock.layer())),
        );
        // Before the fix: the reader was still waiting for an event after the restart.
        expect(seen).toStrictEqual([1, "GAP"]);
    });

    test("a restart and then the query killed gives the GAP, then the end", async () => {
        const { seen, end } = await Effect.runPromise(
            Effect.gen(function* () {
                const { operations, provide } = setup([
                    thenEnd([created(1)], closed("disconnected")),
                    thenEnd([], closed("killed")),
                ]);
                return yield* provide(
                    Effect.gen(function* () {
                        const handle = yield* operations.live(person, { restart: true });
                        return yield* drain(handle.events);
                    }),
                );
            }),
        );
        // Before the fix: [1], then killed.
        expect(seen.map(idOf)).toStrictEqual([1, "GAP"]);
        expect(end).toStrictEqual(closed("killed"));
    });

    test("a full dropping buffer that drops the restart still gives the GAP before the end", async () => {
        const { seen, end } = await Effect.runPromise(
            Effect.gen(function* () {
                const { operations, provide } = setup([
                    thenEnd([created(1)], closed("disconnected")),
                    thenEnd([], closed("killed")),
                ]);
                return yield* provide(
                    Effect.gen(function* () {
                        const handle = yield* operations.live(person, {
                            restart: true,
                            buffer: { capacity: 1, strategy: "dropping" },
                        });
                        yield* Effect.yieldNow;
                        return yield* drain(handle.events);
                    }),
                );
            }),
        );
        expect(seen.map(idOf)).toStrictEqual([1, "GAP"]);
        expect(end).toStrictEqual(closed("killed"));
    });
});

/**
 * The `id` of a live query's handle (2.2.2's `LiveSubscription#id`) is a `Subscribable` to read
 * and to watch: `id.changes` gives the id now, then the new one each time the query is
 * registered again after its connection ended. `unit/client/live.test.ts` reads `id.current`
 * after a restart; this watches it.
 */
import { describe, expect, test } from "bun:test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { LiveQueryId } from "../../../../sdk/src/Brand.ts";
import { closed, created, person, setup, thenEnd, uuids } from "../client/live-fakes.ts";
import { ok } from "../client/tx-live-fakes.ts";

describe("watching a live query's id", () => {
    test("changes gives the id now, then the id of each registration again", async () => {
        // The second registration waits until the watcher has seen the first id.
        const seen = Effect.runSync(Deferred.make<void>());
        const { operations, provide } = setup(
            [thenEnd([created(1)], closed("disconnected")), thenEnd([created(2)], "open")],
            {
                register: (attempt) =>
                    attempt === 1
                        ? Effect.succeed([ok(uuids[0])])
                        : Effect.as(Deferred.await(seen), [ok(uuids[1])]),
            },
        );
        const watched = await Effect.runPromise(
            provide(
                Effect.gen(function* () {
                    const handle = yield* operations.live(person, { restart: true });
                    const ids = yield* Effect.forkChild(
                        Stream.runCollect(
                            Stream.take(
                                Stream.tap(handle.id.changes, () =>
                                    Deferred.succeed(seen, undefined),
                                ),
                                2,
                            ),
                        ),
                        { startImmediately: true },
                    );
                    // The first event, the GAP and the event of the second registration.
                    yield* Stream.runDrain(Stream.take(handle.events, 3));
                    return yield* Fiber.join(ids);
                }),
            ),
        );
        expect(watched).toStrictEqual([
            LiveQueryId(uuids[0]?.toString() ?? ""),
            LiveQueryId(uuids[1]?.toString() ?? ""),
        ]);
    });
});

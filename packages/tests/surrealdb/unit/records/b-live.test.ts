/**
 * The id of a live query attached with `liveOf` (2.2.2's `UnmanagedLiveSubscription#id`): the
 * handle's `id` is the id it was given, to read and to watch, and it never changes, since such a
 * query is never registered again.
 */
import { describe, expect, test } from "bun:test";
import { Effect, Stream } from "effect";
import { LiveQueryId } from "../../../../sdk/src/Brand.ts";
import { created, isLive, setup, thenEnd } from "../client/live-fakes.ts";

const existing = LiveQueryId("018f0f4e-0000-7000-8000-0000000000bb");

describe("liveOf: the handle's id", () => {
    test("is the id it attached to, read and watched, and nothing is registered", async () => {
        const { operations, provide, transport } = setup([thenEnd([created(1)], "open")]);
        const got = await Effect.runPromise(
            provide(
                Effect.flatMap(operations.liveOf(existing), (handle) =>
                    Effect.all({
                        current: handle.id.current,
                        watched: Stream.runCollect(Stream.take(handle.id.changes, 1)),
                    }),
                ),
            ),
        );
        expect(got.current).toBe(existing);
        expect(got.watched).toStrictEqual([existing]);
        expect(transport.calls.filter(isLive)).toHaveLength(0);
    });
});

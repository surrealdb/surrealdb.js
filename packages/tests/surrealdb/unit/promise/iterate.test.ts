/**
 * Decision 14: a stream of the client is an async iterable that closes its scope when the loop
 * ends, however the loop ends. That a scope closed is a finalizer that ran, which only run time
 * shows.
 */
import { describe, expect, test } from "bun:test";
import type { SurrealQueryError } from "@surrealdb/effect";
import { Effect, Exit, Scope, Stream } from "effect";
import { SurrealClient } from "../../../../sdk/src/promise/index.ts";
import { iterate } from "../../../../sdk/src/promise/iterate.ts";
import { fakeLayerWithAll, type Reached } from "./fake.ts";
import { makeRunner, queryError, reason } from "./support.ts";

/** A stream that records when its scope closes. */
const watched = <A>(ended: Array<string>, stream: Stream.Stream<A, SurrealQueryError>) =>
    stream.pipe(Stream.ensuring(Effect.sync(() => ended.push("ended"))));

describe("decision 14: a loop closes its scope when it ends", () => {
    test("a loop yields every element, then the scope closes", async () => {
        const ended: Array<string> = [];
        const seen: Array<number> = [];
        for await (const row of iterate(makeRunner(), watched(ended, Stream.make(1, 2, 3)))) {
            seen.push(row);
        }
        expect(seen).toEqual([1, 2, 3]);
        expect(ended).toEqual(["ended"]);
    });

    test("elements come one chunk at a time, as the loop asks", async () => {
        let pulled = 0;
        const counted = Stream.fromEffect(Effect.sync(() => ++pulled)).pipe(Stream.forever);
        const iterator = iterate(makeRunner(), counted)[Symbol.asyncIterator]();
        expect(await iterator.next()).toEqual({ done: false, value: 1 });
        expect(await iterator.next()).toEqual({ done: false, value: 2 });
        await iterator.return?.();
        expect(pulled).toBeLessThan(4);
    });

    test("leaving the loop early closes the scope", async () => {
        const ended: Array<string> = [];
        const seen: Array<number> = [];
        const endless = watched(
            ended,
            Stream.iterate(0, (n) => n + 1),
        );
        for await (const row of iterate(makeRunner(), endless)) {
            seen.push(row);
            if (seen.length === 3) break;
        }
        expect(seen).toEqual([0, 1, 2]);
        expect(ended).toEqual(["ended"]);
    });

    test("a failure throws the same instance out of the loop, and the scope closes", async () => {
        const ended: Array<string> = [];
        const error = queryError("no");
        const seen: Array<number> = [];
        const failing = watched(ended, Stream.concat(Stream.make(1), Stream.fail(error)));
        const loop = async () => {
            for await (const row of iterate(makeRunner(), failing)) seen.push(row);
        };
        expect(await reason(loop())).toBe(error);
        expect(seen).toEqual([1]);
        expect(ended).toEqual(["ended"]);
    });

    test("each loop runs the stream again from the start, in a scope of its own", async () => {
        const ended: Array<string> = [];
        const iterable = iterate(makeRunner(), watched(ended, Stream.make(1, 2)));
        const first: Array<number> = [];
        const second: Array<number> = [];
        for await (const row of iterable) first.push(row);
        for await (const row of iterable) second.push(row);
        expect([first, second]).toEqual([
            [1, 2],
            [1, 2],
        ]);
        expect(ended).toEqual(["ended", "ended"]);
    });

    test("queryRows starts a fresh query when a second loop follows a break", async () => {
        const starts: Array<Reached> = [];
        const layer = fakeLayerWithAll(starts, {
            queryRows: () => Stream.make(`first-${starts.length}`, `last-${starts.length}`),
        });
        await using db = await SurrealClient.connect(layer);
        const rows = db.queryRows("SELECT VALUE n FROM person");
        expect(starts).toHaveLength(0);

        const first: Array<unknown> = [];
        for await (const row of rows) {
            first.push(row);
            break;
        }
        expect(first).toEqual(["first-1"]);
        expect(starts).toHaveLength(1);

        const second: Array<unknown> = [];
        for await (const row of rows) second.push(row);
        expect(second).toEqual(["first-2", "last-2"]);
        expect(starts).toHaveLength(2);
    });

    test("calls of next made together are served in order", async () => {
        const iterator = iterate(makeRunner(), Stream.make(1, 2, 3))[Symbol.asyncIterator]();
        const all = await Promise.all([iterator.next(), iterator.next(), iterator.next()]);
        expect(all.map((result) => result.value)).toEqual([1, 2, 3]);
        expect(await iterator.next()).toEqual({ done: true, value: undefined });
    });

    test("an abort ends the loop with the signal's reason, and the scope closes", async () => {
        const ended: Array<string> = [];
        const controller = new AbortController();
        const why = new Error("stop");
        const waiting = watched(ended, Stream.concat(Stream.make(1), Stream.never));
        const loop = async () => {
            for await (const _ of iterate(makeRunner(), waiting, { signal: controller.signal })) {
                controller.abort(why);
            }
        };
        expect(await reason(loop())).toBe(why);
        expect(ended).toEqual(["ended"]);
    });

    test("a timeout bounds the whole loop", async () => {
        const ended: Array<string> = [];
        const waiting = watched(ended, Stream.concat(Stream.make(1), Stream.never));
        const loop = async () => {
            for await (const _ of iterate(makeRunner(), waiting, { timeout: 5 })) {
                // the first element arrives at once, the second never
            }
        };
        expect(await reason(loop())).toHaveProperty("name", "TimeoutError");
        expect(ended).toEqual(["ended"]);
    });

    test("return ends a pull that waits: both settle, the next one done, and the scope closes", async () => {
        const ended: Array<string> = [];
        const started = Promise.withResolvers<void>();
        const idle = Stream.fromEffect(Effect.sync(() => started.resolve())).pipe(
            Stream.drain,
            Stream.concat(Stream.never),
        );
        const iterator = iterate(makeRunner(), watched(ended, idle))[Symbol.asyncIterator]();
        const next = iterator.next();
        await started.promise;
        expect(await iterator.return?.()).toEqual({ done: true, value: undefined });
        expect(await next).toEqual({ done: true, value: undefined });
        expect(ended).toEqual(["ended"]);
        expect(await iterator.next()).toEqual({ done: true, value: undefined });
    }, 1000);

    test("return while the loop opens: both settle, and the stream is never pulled", async () => {
        let pulled = false;
        const stream = Stream.fromEffect(
            Effect.sync(() => {
                pulled = true;
            }),
        );
        const iterator = iterate(makeRunner(), stream)[Symbol.asyncIterator]();
        const next = iterator.next();
        expect(await iterator.return?.()).toEqual({ done: true, value: undefined });
        expect(await next).toEqual({ done: true, value: undefined });
        expect(pulled).toBe(false);
    }, 1000);

    test("closing the owning scope discards buffered rows", async () => {
        const ended: string[] = [];
        const owner = Effect.runSync(Scope.make());
        const iter = iterate(makeRunner().within(owner), watched(ended, Stream.make(1, 2)))[
            Symbol.asyncIterator
        ]();
        expect(await iter.next()).toEqual({ done: false, value: 1 });
        await Effect.runPromise(Scope.close(owner, Exit.void));
        expect(await reason(iter.next())).toHaveProperty("name", "AbortError");
        expect(await iter.next()).toEqual({ done: true, value: undefined });
        expect(ended).toEqual(["ended"]);
    });

    test("an abort between buffered rows rejects once with the signal's reason", async () => {
        const ended: string[] = [];
        const controller = new AbortController();
        const iter = iterate(makeRunner(), watched(ended, Stream.make(1, 2)), {
            signal: controller.signal,
        })[Symbol.asyncIterator]();
        await iter.next();
        const why = new Error("stop");
        controller.abort(why);
        expect(await reason(iter.next())).toBe(why);
        expect(await iter.next()).toEqual({ done: true, value: undefined });
        expect(ended).toEqual(["ended"]);
    });

    test("closing the owning scope interrupts a pull that waits", async () => {
        const ended: Array<string> = [];
        const started = Promise.withResolvers<void>();
        const waiting = Stream.fromEffect(Effect.sync(() => started.resolve())).pipe(
            Stream.drain,
            Stream.concat(Stream.never),
        );
        const owner = Effect.runSync(Scope.make());
        const runner = makeRunner().within(owner);
        const iterator = iterate(runner, watched(ended, waiting))[Symbol.asyncIterator]();
        const next = reason(iterator.next());
        await started.promise;
        await Effect.runPromise(Scope.close(owner, Exit.void));
        const rejected = await next;
        expect(rejected).toBeInstanceOf(DOMException);
        expect(rejected).toHaveProperty("name", "AbortError");
        expect(ended).toEqual(["ended"]);
        expect(await iterator.next()).toEqual({ done: true, value: undefined });
    });
});

/**
 * Ported from `packages/tests/surrealdb/unit/reconnect-defaults.test.ts` of 2.2.2.
 *
 * 2.2.2 pins its reconnect defaults because every other SDK is written to match them: the first
 * wait is two seconds (the delay of attempt n is 1 s × 2ⁿ, with n counting from 1), each wait
 * doubles, jitter is ±10 %, no wait is longer than twenty seconds with the jitter included, and
 * it never gives up. 3.0 states the default as a `Schedule`, `defaultReconnect`, which says it is
 * 2.2.2's. These tests measure the waits it makes under the test clock.
 *
 * The default matches 2.2.2's: every case of the 2.2.2 file holds. The schedule's own tests are
 * in `unit/transport/reconnect.test.ts`.
 *
 * What 2.2.2 configured with `enabled: false` and `attempts: n` is the caller's own `Schedule`
 * in 3.0; that a schedule that gives up ends `connect` with the count is decision 23's test in
 * `unit/transport/websocket.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { defaultReconnect } from "../../../../sdk/src/transport/WebSocket.ts";

/** The waits between `count` attempts that the default schedule makes, in milliseconds. */
const waits = (count: number): Promise<ReadonlyArray<number>> =>
    Effect.runPromise(
        Effect.provide(
            Effect.gen(function* () {
                const times: Array<number> = [];
                const attempt = Effect.flatMap(Clock.currentTimeMillis, (now) => {
                    times.push(now);
                    return Effect.fail("unreachable" as const);
                });
                const fiber = yield* Effect.forkChild(Effect.retry(attempt, defaultReconnect));
                while (times.length <= count) yield* TestClock.adjust("25 seconds");
                yield* Fiber.interrupt(fiber);
                return times.slice(1, count + 1).map((time, index) => time - (times[index] ?? 0));
            }),
            TestClock.layer(),
        ),
    );

const retryDelayMax = 20_000;

/**
 * A wait is a difference of two clock readings in fractional milliseconds, so it can come out a
 * rounding error above the cap; a microsecond of slack absorbs that.
 */
const rounding = 0.001;

describe("the reconnect defaults", () => {
    test("double from two seconds and stop growing at twenty", async () => {
        const expected = [2000, 4000, 8000, 16000, 20000, 20000, 20000];
        const measured = await waits(expected.length);
        for (const [index, base] of expected.entries()) {
            const delay = measured[index] ?? 0;
            expect(delay).toBeLessThanOrEqual(retryDelayMax + rounding);
            expect(delay).toBeGreaterThanOrEqual(base * 0.9 - 1);
            expect(delay).toBeLessThanOrEqual(base * 1.1 + 1);
        }
    });

    test("never wait longer than twenty seconds, jitter included", async () => {
        for (let sample = 0; sample < 20; sample++) {
            for (const delay of await waits(12))
                expect(delay).toBeLessThanOrEqual(retryDelayMax + rounding);
        }
    });

    test("never give up on their own, however long the server is away", async () => {
        const measured = await waits(200);
        expect(measured).toHaveLength(200);
        for (const delay of measured) expect(delay).toBeGreaterThan(0);
    });
});

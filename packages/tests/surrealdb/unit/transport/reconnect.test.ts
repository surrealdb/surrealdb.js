/**
 * The WebSocket transport's default reconnect schedule is 2.2.2's: the wait before attempt n,
 * counted from 1, is 1 s × 2ⁿ, moved by up to ±10 %, then capped at twenty seconds, and it never
 * gives up (`sdk/src/internal/reconnect.ts`, `sdk/src/internal/backoff.ts`). Other SDKs are
 * written to match these numbers, so they are measured here under the test clock, on many
 * samples of the jitter.
 *
 * What 2.2.2 configured with `enabled: false` and `attempts: n` is the caller's own `Schedule` in
 * 3.0: that a schedule that gives up ends `connect` is decision 23's test in `websocket.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { defaultReconnect } from "../../../../sdk/src/transport/WebSocket.ts";

/** The waits, in milliseconds, between the first `count + 1` attempts of the default schedule. */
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
                // Rounded to a microsecond: the clock adds the waits up, and a difference of two sums
                // carries their rounding.
                return times
                    .slice(1, count + 1)
                    .map((time, index) => Math.round((time - (times[index] ?? 0)) * 1000) / 1000);
            }),
            TestClock.layer(),
        ),
    );

const DELAY_MAX = 20_000;
const SAMPLES = 25;

describe("the default reconnect schedule", () => {
    test("doubles from two seconds and stops growing at twenty, within ±10 %", async () => {
        const bases = [2000, 4000, 8000, 16000, 20000, 20000, 20000];
        for (let sample = 0; sample < SAMPLES; sample++) {
            const measured = await waits(bases.length);
            for (const [index, base] of bases.entries()) {
                const delay = measured[index] ?? 0;
                expect(delay).toBeGreaterThanOrEqual(base * 0.9 - 1);
                expect(delay).toBeLessThanOrEqual(Math.min(base * 1.1 + 1, DELAY_MAX));
            }
        }
    });

    test("never waits longer than twenty seconds, jitter included", async () => {
        for (let sample = 0; sample < SAMPLES; sample++) {
            for (const delay of await waits(12)) expect(delay).toBeLessThanOrEqual(DELAY_MAX);
        }
    });

    test("never gives up on its own, however long the server is away", async () => {
        const measured = await waits(200);
        expect(measured).toHaveLength(200);
        for (const delay of measured) expect(delay).toBeGreaterThan(0);
    });
});

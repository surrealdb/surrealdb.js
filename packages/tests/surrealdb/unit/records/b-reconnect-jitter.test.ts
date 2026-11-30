/**
 * The jitter of `defaultReconnect`, 2.2.2's ±10 % (`internal/reconnect.ts:19`). The ported
 * `unit/ported/reconnect-defaults.test.ts` checks that each wait stays within its bounds, which a
 * schedule with no jitter at all also does; this checks that the waits do move, and by more than
 * half of the tenth, so the jitter is there and is 2.2.2's width.
 */
import { describe, expect, test } from "bun:test";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { defaultReconnect } from "../../../../sdk/src/transport/WebSocket.ts";

/** The first three waits of the default schedule, in milliseconds: 2, 4 and 8 seconds unjittered. */
const firstWaits = (): Promise<ReadonlyArray<number>> =>
    Effect.runPromise(
        Effect.provide(
            Effect.gen(function* () {
                const times: Array<number> = [];
                const attempt = Effect.flatMap(Clock.currentTimeMillis, (now) => {
                    times.push(now);
                    return Effect.fail("unreachable" as const);
                });
                const fiber = yield* Effect.forkChild(Effect.retry(attempt, defaultReconnect));
                while (times.length <= 3) yield* TestClock.adjust("25 seconds");
                yield* Fiber.interrupt(fiber);
                return times.slice(1, 4).map((time, index) => time - (times[index] ?? 0));
            }),
            TestClock.layer(),
        ),
    );

describe("the jitter of the default reconnect schedule", () => {
    test("moves each wait by up to a tenth, and by more than a twentieth at times", async () => {
        const bases = [2000, 4000, 8000];
        const factors: Array<number> = [];
        for (let sample = 0; sample < 20; sample++) {
            for (const [index, delay] of (await firstWaits()).entries()) {
                factors.push(delay / (bases[index] ?? 1));
            }
        }
        expect(factors).toHaveLength(60);
        for (const factor of factors) {
            expect(factor).toBeGreaterThanOrEqual(0.9 - 0.001);
            expect(factor).toBeLessThanOrEqual(1.1 + 0.001);
        }
        // With a uniform ±10 %, half the waits move by more than 5 %; sixty that do not would
        // happen once in 2⁶⁰ runs.
        expect(factors.some((factor) => Math.abs(factor - 1) > 0.05)).toBe(true);
        expect(factors.some((factor) => factor < 0.95)).toBe(true);
    });
});

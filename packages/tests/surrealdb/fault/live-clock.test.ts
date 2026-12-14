/**
 * A contract test of Effect's live clock, for D7 of `v3/DEFECTS.md` (#594): a delay above
 * 2³¹−1 ms given to `setTimeout` fires at once, and 2.2.2 gave it its reconnect wait, its pong
 * timeout and its request timeout. 3.0 waits with Effect's clock for each of them, so the
 * behaviour 3.0 relies on is the live clock's: it asks `setTimeout` for no more than 2³¹−1 ms at
 * a time and ends the wait when the last part fires.
 *
 * The other tests of D7 run under the test clock, which never calls `setTimeout`. These run the
 * live clock and record each `setTimeout` it asks for, and fire each part by hand, so a 30-day
 * wait takes no time. If the clock gave `setTimeout` the whole delay, or ended early, they fail.
 * The first test is the control: the runtime's own `setTimeout` still has the 2.x defect.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { nextTurn } from "../runtime/suites/turn.ts";

const MAX_TIMER = 2 ** 31 - 1;
const thirtyDaysInMillis = 30 * 24 * 60 * 60 * 1000;
const thirtyDays = Duration.millis(thirtyDaysInMillis);

const realSetTimeout = globalThis.setTimeout;
type Handle = ReturnType<typeof realSetTimeout>;

/** One `setTimeout` the clock asked for, which the test fires by hand. */
interface Asked {
    readonly delay: number;
    readonly fire: () => void;
    readonly handle: Handle;
}

/** Records every `setTimeout` and `clearTimeout`, and fires none of them by itself. */
const recordTimers = () => {
    const asked: Array<Asked> = [];
    const cleared: Array<unknown> = [];
    const recording = (callback: () => void, delay?: number): Handle => {
        // A real timer that never fires stands for the handle, so `clearTimeout` gets its own type.
        const handle = realSetTimeout(() => undefined, MAX_TIMER);
        asked.push({ delay: delay ?? 0, fire: callback, handle });
        return handle;
    };
    // type assertion at a boundary: `setTimeout`'s declared type has overloads and a
    // `__promisify__` member that a recording function cannot have.
    const set = spyOn(globalThis, "setTimeout").mockImplementation(recording as typeof setTimeout);
    const clear = spyOn(globalThis, "clearTimeout").mockImplementation((handle) => {
        cleared.push(handle);
    });
    return {
        asked,
        cleared,
        restore: () => {
            set.mockRestore();
            clear.mockRestore();
            for (const timer of asked) clearTimeout(timer.handle);
        },
    };
};

/** Lets the fiber run up to its next wait. Use a task that is independent of the timers under test. */
const settle = () => nextTurn();

/** Runs an effect on the live clock, and says whether it has ended. */
const running = <A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal) => {
    let ended = false;
    const exit = Effect.runPromiseExit(effect, signal === undefined ? undefined : { signal }).then(
        (exit) => {
            ended = true;
            return exit;
        },
    );
    return { exit, ended: () => ended };
};

let restore: (() => void) | undefined;
afterEach(() => {
    restore?.();
    restore = undefined;
});

describe("D7: the live clock never asks setTimeout for more than 2^31-1 ms", () => {
    test("control: the runtime's setTimeout fires a delay of 2^31 ms at once", async () => {
        const started = Date.now();
        const elapsed = await new Promise<number>((resolve) => {
            const late = realSetTimeout(() => resolve(-1), 2_000);
            realSetTimeout(() => {
                clearTimeout(late);
                resolve(Date.now() - started);
            }, 2 ** 31);
        });
        expect(elapsed).toBeGreaterThanOrEqual(0);
        expect(elapsed).toBeLessThan(2_000);
    });

    test("a 30-day sleep is asked for in parts of at most 2^31-1 ms, and ends when the last fires", async () => {
        const timers = recordTimers();
        restore = timers.restore;
        const sleep = running(Effect.sleep(thirtyDays));
        await settle();

        // Each part is asked for only when the one before it fires, and the sleep does not end
        // before the last one has.
        const parts: Array<number> = [];
        while (!sleep.ended()) {
            const next = timers.asked[parts.length];
            expect(next).toBeDefined();
            if (next === undefined) break;
            expect(next.delay).toBeGreaterThan(0);
            expect(next.delay).toBeLessThanOrEqual(MAX_TIMER);
            parts.push(next.delay);
            next.fire();
            await settle();
        }

        expect(parts).toEqual([MAX_TIMER, thirtyDaysInMillis - MAX_TIMER]);
        expect(Exit.isSuccess(await sleep.exit)).toBe(true);
    });

    test("a 30-day timeout neither fires at once nor never: it fires when its last part does", async () => {
        const timers = recordTimers();
        restore = timers.restore;
        const timeout = running(Effect.timeout(Effect.never, thirtyDays));
        await settle();

        const [first] = timers.asked;
        expect(first?.delay).toBe(MAX_TIMER);
        first?.fire();
        await settle();
        expect(timeout.ended()).toBe(false);

        const second = timers.asked[1];
        expect(second?.delay).toBe(thirtyDaysInMillis - MAX_TIMER);
        second?.fire();
        await settle();

        expect(timeout.ended()).toBe(true);
        expect(Exit.isFailure(await timeout.exit)).toBe(true);
        expect(timers.asked.every((timer) => timer.delay <= MAX_TIMER)).toBe(true);
    });

    test("interrupting a long sleep clears the timer of the part it waits on", async () => {
        const timers = recordTimers();
        restore = timers.restore;
        const abort = new AbortController();
        const sleep = running(Effect.sleep(thirtyDays), abort.signal);
        await settle();
        const [first] = timers.asked;
        expect(first).toBeDefined();

        abort.abort();
        expect(Exit.isFailure(await sleep.exit)).toBe(true);
        expect(timers.cleared).toContain(first?.handle);
        expect(timers.asked).toHaveLength(1);
    });
});

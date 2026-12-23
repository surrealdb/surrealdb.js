/**
 * Running a transport test under the test clock.
 */
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

/** Lets forked fibers run up to their next wait. */
export const settle = Effect.gen(function* () {
    for (let turn = 0; turn < 16; turn++) yield* Effect.yieldNow;
});

/** Runs a test in a scope, under the test clock. */
export const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
    Effect.runPromise(Effect.provide(Effect.scoped(program), TestClock.layer()));

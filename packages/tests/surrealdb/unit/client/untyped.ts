/**
 * Runs what a caller without the types made by calling an operation with arguments the types
 * refuse, through `Reflect.apply`: the exit, or `undefined` when it made no `Effect`.
 */
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";

export const runUntyped = (made: unknown): Promise<Exit.Exit<unknown, unknown> | undefined> =>
    Effect.isEffect(made)
        ? Effect.runPromiseExit(
              made as Effect.Effect<unknown, unknown>, // type assertion: what an untyped caller made; a queryable on a plain route needs no service
          )
        : Promise.resolve(undefined);

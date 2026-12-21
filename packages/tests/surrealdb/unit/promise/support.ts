/** Helpers of the facade's unit tests. */

import { SurrealQueryError } from "@surrealdb/effect";
import { Context, Effect, Layer, ManagedRuntime, Scope } from "effect";
import { Runner, Shared } from "../../../../sdk/src/promise/run.ts";

/** A query error, as the server's frame reader makes one. */
export const queryError = (message: string): SurrealQueryError =>
    new SurrealQueryError({ code: -1, message, details: undefined, statement: undefined });

/** A runner over a runtime of its own, with no services. */
export const makeRunner = (): Runner =>
    new Runner(
        new Shared(ManagedRuntime.make(Layer.empty)),
        Context.empty(),
        Effect.runSync(Scope.make()),
    );

/** What a Promise settled with: its rejection, or `"resolved"`. */
export const reason = (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
        () => "resolved",
        (rejected: unknown) => rejected,
    );

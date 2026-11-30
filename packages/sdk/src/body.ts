/**
 * The check of an operation's body against the type it is declared with (decision 32, as ruled at
 * the first milestone review).
 *
 * The public type of an operation is a set of overloads, or generic in the hooks of a statement,
 * and one function behind it cannot be declared with that type: it is given it at one commented
 * boundary. What that boundary gives is not checked. So each body is checked beside it: its
 * success, its error and its services, as the compiler infers them from the body, must be exactly
 * what the widest of the operation's forms declares. A body that gains a failure, a service or an
 * answer the declaration does not name, or loses one it names, does not compile.
 *
 * `Exactly<F, A, E, R>` is `F` when `F` answers with an `Effect` or a `Stream` whose channels are
 * exactly `A`, `E` and `R`, and `never` otherwise; it is applied with `satisfies`, so the check
 * changes nothing at run time. The negative type tests of `typecheck/client/body.ts` show that a
 * copy of a body with an undeclared error, an undeclared service or a wrong answer is refused.
 *
 * Internal: not exported from the entry.
 */
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";
import type * as Types from "effect/Types";

/** The three channels of what a body answers with, or `never` for anything else. */
export type ChannelsOf<Out> = [Out] extends [Effect.Effect<infer A, infer E, infer R>]
    ? readonly [A, E, R]
    : [Out] extends [Stream.Stream<infer A, infer E, infer R>]
      ? readonly [A, E, R]
      : never;

/**
 * `F` when what it answers with has exactly the success `A`, the error `E` and the services `R`;
 * `never` otherwise, so that `body satisfies Exactly<typeof body, A, E, R>` does not compile.
 */
export type Exactly<F, A, E, R> = F extends (...args: never) => infer Out
    ? Types.Equals<ChannelsOf<Out>, readonly [A, E, R]> extends true
        ? F
        : never
    : never;

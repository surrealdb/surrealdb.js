/**
 * The request timeout of the calls inside one effect, in place of the client's `requestTimeout`
 * (ruling 2 of the second review): 2.2.2's `requestTimeout(milliseconds)` of a builder, which
 * could allow a call more time than the connection's limit, or none with `0`.
 *
 * `Surreal.withRequestTimeout(limit)` provides it. Every call of a session or a transaction made
 * inside reads it when it is sent and carries it as its own deadline, which replaces the
 * configured one: one deadline still covers the wait for the start, the wait for a connection and
 * the request (decision 19), and the transport, which owns the write, says whether the call was
 * sent. `"none"` waits without limit. One inside another takes the shorter of the two limits,
 * so an inner one never lengthens what the caller set around it. `Effect.timeout` around the calls
 * still shortens them.
 *
 * Internal but for `withRequestTimeout`: the reference is not exported from the entry, so the
 * caller provides it only through that function.
 */
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

/** The limit the calls of the current fiber carry, or `undefined` for the configured one. */
export const CurrentRequestTimeout = Context.Reference<Duration.Input | undefined>(
    "surrealdb/RequestTimeout",
    { defaultValue: () => undefined },
);

/** What `withRequestTimeout` takes: a duration, or `"none"` to wait without limit. */
export type RequestTimeoutLimit = Duration.Input | "none";

/**
 * Replaces the client's `requestTimeout` for every call inside `self`, the calls of a
 * transaction's body and of a session made inside included. A pipeable:
 * `db.query(text).pipe(Surreal.withRequestTimeout("2 minutes"))`. Inside another, the shorter
 * of the two limits applies: an inner `"5 seconds"` or `"none"` inside an outer `"200 millis"`
 * still fails at 200 milliseconds.
 */
export const withRequestTimeout =
    (limit: RequestTimeoutLimit) =>
    <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
        Effect.flatMap(Effect.service(CurrentRequestTimeout), (outer) => {
            const own = limit === "none" ? Duration.infinity : limit;
            // A limit given is a valid input: `RequestTimeoutLimit` admits no other.
            const applied =
                outer === undefined
                    ? own
                    : Duration.min(Duration.fromInputUnsafe(outer), Duration.fromInputUnsafe(own));
            return Effect.provideService(CurrentRequestTimeout)(applied)(self);
        });

/**
 * The limit a deadline the client computes is to use: that of `withRequestTimeout` around the
 * caller, else the configured one. Read when the call runs, so a call made outside and run inside
 * takes the limit it runs under.
 */
export const limitOf = (
    configured: Duration.Input | undefined,
): Effect.Effect<Duration.Input | undefined> =>
    Effect.map(Effect.service(CurrentRequestTimeout), (override) => override ?? configured);

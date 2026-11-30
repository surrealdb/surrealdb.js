/**
 * Where a call goes, and what is checked before it is sent.
 *
 * Every operation of a session or a transaction is made from a `Route`: the transport that
 * carries it, the session and the transaction it belongs to, and the check `admit`, which runs
 * when the call runs and before anything is sent. A closed session admits nothing
 * (`session-closed`); a transaction whose body has ended admits nothing (`transaction-ended`,
 * `v3/TYPES.md`). So a call built while it was allowed and run later is refused when it runs.
 *
 * The results of a `query` are read here too, from `answers.ts`: one entry per statement, and the
 * first that failed becomes the server's error for that statement. The message text is never
 * read for meaning.
 *
 * Internal: not exported from the entry.
 */
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { SessionId, TransactionId } from "./Brand.ts";
import {
    type CallFailure,
    type RpcMethod,
    type ServerFailure,
    type ServerFeature,
    type SurrealConnectionUnavailableError,
    type SurrealTimeoutError,
    SurrealUnsupportedFeatureError,
    type SurrealUsageError,
} from "./errors.ts";
import type { Call, ConnectionId, StreamChunk, TransportShape } from "./transport/Transport.ts";

/**
 * What a call of a session waits on before it is sent when the client starts in the background
 * (decision 23): the start of the connection's own session. It fails when the start failed, so
 * that nothing is sent after it, and fails as not sent when the start has not ended within the
 * request timeout, which covers the wait as it covers the request (decision 19).
 */
export type StartWait = Effect.Effect<
    void,
    SurrealConnectionUnavailableError | SurrealTimeoutError<false>
>;

/** What every call of one session or one transaction carries. */
export interface Route {
    readonly transport: TransportShape;
    readonly session: SessionId | undefined;
    readonly transaction: TransactionId | undefined;
    /**
     * Runs when a call runs, before anything is sent. For a session's route it waits for the
     * client's start first, and fails as the wait does after a failed one (decision 23).
     */
    readonly admit: Effect.Effect<void, SurrealUsageError | StartWaitFailure>;
    /**
     * The wait for the client's start, for a session's route; a transaction's has none, since
     * its transaction began after the start. It runs before `admit`, which then finds the start
     * ended.
     */
    readonly started?: StartWait;
    /**
     * The request timeout, with `started`: the time a call waited for the start is taken off it,
     * and what is left is the call's own `timeout`, so that one deadline covers both.
     */
    readonly limit?: Duration.Duration;
    /**
     * The client's request timeout, for a wait that is not a call of the transport, which applies
     * its own: the wait of a transaction's `begin` or a live query's registration for a
     * connection (decision 19). Absent when the client sets none.
     */
    readonly requestTimeout?: Duration.Input;
    /**
     * The admission again, as plain synchronous code, for the transport to run in the turn it
     * writes the call (decision 33): a call that waited for a connection may have outlived its
     * session. `undefined` when the call may go.
     */
    readonly recheck?: () => SurrealUsageError | undefined;
}

/** The call's wait for the client's start, and then its admission. */
export const admitted = (
    route: Route,
): Effect.Effect<void, SurrealUsageError | StartWaitFailure> =>
    route.started === undefined ? route.admit : Effect.andThen(route.started, route.admit);

/** What the wait for the start fails with. */
export type StartWaitFailure = Effect.Error<StartWait>;

/** The call of one RPC method on a route. */
export const callOf = (route: Route, method: RpcMethod, params: ReadonlyArray<unknown>): Call => ({
    method,
    params,
    ...(route.session === undefined ? {} : { session: route.session }),
    ...(route.transaction === undefined ? {} : { transaction: route.transaction }),
});

/** Sends one call on a route, once it is admitted. Its answer is not decoded. */
export const send = (
    route: Route,
    method: RpcMethod,
    params: ReadonlyArray<unknown> = [],
): Effect.Effect<unknown, CallFailure> => {
    const made = callOf(route, method, params);
    const write = (call: Call) =>
        route.recheck === undefined
            ? route.transport.request(call)
            : route.transport.request({ ...call, recheck: route.recheck });
    const limit = route.limit;
    if (route.started === undefined || limit === undefined) {
        return Effect.andThen(admitted(route), write(made));
    }
    // One deadline over the wait for the start and the request: what the wait left of it is the
    // call's own timeout.
    return Effect.gen(function* () {
        const began = yield* Clock.currentTimeMillis;
        yield* admitted(route);
        const waited = (yield* Clock.currentTimeMillis) - began;
        const left = Math.max(0, Duration.toMillis(limit) - waited);
        return yield* write({ ...made, timeout: Duration.millis(left) });
    });
};

/**
 * The result of every statement of a query's answer, in order, or the failure that made the
 * query fail: `answers.ts` is the one reader of a query's answer.
 */
export { resultsOf } from "./answers.ts";

/**
 * Whether a capability was granted by this route's own transport. A context can hold two
 * transports, and a capability's key is exported, so the type cannot prove it (`other-connection`
 * in `v3/TYPES.md`): the identity is compared by reference before anything is sent.
 */
export const sameConnection = (route: Route, granted: { readonly connection: ConnectionId }) =>
    granted.connection === route.transport.connection;

/** The server's ten kinds, by tag: the table does not compile unless it names every one. */
const serverTags = Object.freeze({
    SurrealValidationError: true,
    SurrealConfigurationError: true,
    SurrealThrownError: true,
    SurrealQueryError: true,
    SurrealSerializationError: true,
    SurrealNotAllowedError: true,
    SurrealNotFoundError: true,
    SurrealAlreadyExistsError: true,
    SurrealServerConnectionError: true,
    SurrealServerInternalError: true,
} as const satisfies { readonly [Tag in ServerFailure["_tag"]]: true });

/** True for one of the server's ten kinds: the request reached the server and it said no. */
export const isServerFailure = (error: { readonly _tag: string }): error is ServerFailure =>
    Object.hasOwn(serverTags, error._tag);

/**
 * The rows a chunk of a streamed `query` carries: a batch's rows, or the value of a statement the
 * server did not stream, one row per element when it is a list, and none for `NONE`. A
 * statement's failure fails the stream with the server's error for it; the end of a statement
 * carries no row.
 */
export const rowsOfChunk = (chunk: StreamChunk): Stream.Stream<unknown, ServerFailure> => {
    switch (chunk.kind) {
        case "rows":
            return Stream.fromIterable(chunk.rows);
        case "single":
            // A statement whose result is `NONE`, such as a `LET`, gives no row, as in 2.2.2
            // (`sdk/src/utils/stream-views.ts`); `NULL` is a row. `queryStream` still shows it.
            if (chunk.value === undefined) return Stream.empty;
            return Array.isArray(chunk.value)
                ? Stream.fromIterable(chunk.value)
                : Stream.make(chunk.value);
        case "finished":
            return Stream.empty;
        case "failed":
            return Stream.fail(chunk.error);
    }
};

/**
 * Succeeds when this route's server can do `feature`, by its version (decision 30: what depends
 * on the version is an error, not a capability). Otherwise fails with
 * `SurrealUnsupportedFeatureError`, naming the version the server gives, or `unknown` when it
 * gives none. Nothing else is sent, and nothing before the call is admitted.
 */
export const requireFeature = (
    route: Route,
    feature: ServerFeature,
): Effect.Effect<void, SurrealUnsupportedFeatureError | SurrealUsageError | StartWaitFailure> =>
    // Admitted first, as every call is: the version is known only once the client's start
    // ended, and a detached session sends nothing, its `version` included.
    Effect.andThen(
        admitted(route),
        Effect.suspend(() =>
            route.transport.supports(feature)
                ? Effect.void
                : Effect.flatMap(
                      Effect.orElseSucceed(
                          Effect.map(
                              route.recheck === undefined
                                  ? route.transport.request({ method: "version", params: [] })
                                  : route.transport.request({
                                        method: "version",
                                        params: [],
                                        recheck: route.recheck,
                                    }),
                              (answer) => (typeof answer === "string" ? answer : "unknown"),
                          ),
                          () => "unknown",
                      ),
                      (version) =>
                          Effect.fail(new SurrealUnsupportedFeatureError({ feature, version })),
                  ),
        ),
    );

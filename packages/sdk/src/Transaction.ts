/**
 * Both transaction shapes (decisions 12, 33 and 37): a batch of queries sent as one request
 * inside `BEGIN` and `COMMIT`, and the interactive transaction of `withTransaction`.
 *
 * The session is the `client` lane's. It gains each shape from a function here, given the
 * transport its calls go to and the session they run in (`SessionRoute`), so the rules of a
 * transaction live in one place whatever the session looks like.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";
import { allSucceeded, resultsOf } from "./answers.ts";
import { BoundQuery, render } from "./BoundQuery.ts";
import type { SessionId, TransactionId } from "./Brand.ts";
import * as Capability from "./Capability.ts";
import { tryOnce } from "./cleanup.ts";
import {
    type CallFailure,
    deliveryOf,
    isTransactionConflict,
    type OutcomeUnknownCause,
    SurrealEncodeError,
    SurrealProtocolError,
    SurrealTimeoutError,
    SurrealTransactionOutcomeUnknownError,
    type SurrealUnsupportedFeatureError,
    SurrealUsageError,
    type TransactionConflict,
} from "./errors.ts";
import { type BatchCall, type BatchTransport, batchCheck, batchVersion } from "./internal/batch.ts";
import { isVersionSupported } from "./internal/version.ts";
import type { Queryable } from "./Query.ts";
import { CurrentRequestTimeout, limitOf } from "./RequestTimeout.ts";
import type { Route } from "./Route.ts";
import { controlIn, leadingKeywords, transactionKeywords } from "./statements.ts";
import { annotate, operation } from "./telemetry.ts";
import type {
    Call,
    CheckedCall,
    ConnectionStatus,
    RequestFailure,
    TransportShape,
} from "./transport/Transport.ts";

declare const TransactionTypeId: unique symbol;

/**
 * The bound of every region. It has no exported name, though a program that sets out to can read
 * it out of the type of `withTransaction`. When the compiler infers what a body needs, it puts
 * the bound in for the region, so the requirement of the body's own transaction is
 * `Transaction<RegionBound>`, and only that is removed: a service of the caller's that happens to
 * be keyed by `Transaction<unknown>` stays a requirement.
 */
declare const RegionBound: unique symbol;
type RegionBound = typeof RegionBound;

/**
 * The requirement that the calls of one transaction carry. `Region` stands for that transaction
 * and no other: it is a type that only the body of `withTransaction` can see, and the requirement
 * is invariant in it. So a call that still needs its transaction cannot be run outside it, and
 * nothing whose type holds the region, not the handle, a call or a function over them, can be
 * returned from the body.
 *
 * The type stops where the requirement is met: inside the body, code can capture it. So a call
 * or a stream checks its transaction's lease when it runs (`transaction-revoked` in
 * `v3/TYPES.md`), and fails with `SurrealUsageError` after the transaction has ended.
 */
export interface Transaction<in out Region> {
    readonly [TransactionTypeId]: Types.Invariant<Region>;
}

/**
 * The handle of one interactive transaction. Code that works on a session or a transaction alike
 * takes a `Queryable<R>` instead. A call or a stream that runs after the transaction has ended
 * fails with `SurrealUsageError`.
 */
export interface TransactionHandle<in out Region> extends Queryable<Transaction<Region>> {}

/**
 * Repeating a transaction that the server reports as a conflict (decision 37). The SDK repeats
 * only a unit it made atomic, and only when the server reports the conflict for the transaction,
 * so that it was not applied. Work of the body outside the database is not rolled back and runs
 * again: set this only for a body that is safe to run twice.
 *
 * In `withTransaction`, the conflict of a call on the handle repeats the body whatever error that
 * call failed with: a statement whose `classify` gives the conflict an error of its own is
 * repeated as one that leaves it alone. The schedule is given the server's conflict either way,
 * and when it gives up the failure is the call's own, what `classify` gave. The body must end
 * with the failure of that call, the same value: an error the body makes from it, with
 * `Effect.mapError` or by catching it and failing with another, is the body's, and is not
 * repeated. Repeat that one around the transaction, with `Effect.retry`.
 */
export interface TransactionOptions {
    readonly retryConflicts?: Schedule.Schedule<unknown, TransactionConflict>;
}

/**
 * The type of a body of `withTransaction` declared apart from the call. A body declared with a
 * region of its own, `<Rg>(tx: TransactionHandle<Rg>) => ...`, has no bound, so what it needs is
 * inferred as `Transaction<unknown>`, which `withTransaction` does not remove: such a program
 * does not compile where it is run. Declare the body with this type instead.
 */
export type TransactionBody<A, E, R> = <Region extends RegionBound>(
    tx: TransactionHandle<Region>,
) => Effect.Effect<A, E, R | Transaction<Region>>;

/** What an interactive transaction adds to the failures of its body. */
export type TransactionFailure =
    | CallFailure
    | SurrealTransactionOutcomeUnknownError
    | SurrealUnsupportedFeatureError;

/**
 * An interactive transaction. Commits when `body` succeeds. Cancels otherwise. The body's need
 * for its transaction is met here and nowhere else.
 */
export type WithTransaction = <A, E, R>(
    body: <Region extends RegionBound>(
        tx: TransactionHandle<Region>,
    ) => Effect.Effect<A, E, R | Transaction<Region>>,
    options?: TransactionOptions,
) => Effect.Effect<
    A,
    E | TransactionFailure,
    Exclude<R, Transaction<RegionBound>> | Capability.Transactions
>;

// ---------------------------------------------------------------------------------------------
// What a session's transactions run on
// ---------------------------------------------------------------------------------------------

/**
 * Where the calls of one session go: its client's transport, the session on the server, and the
 * session's own check. A `Route` of `Route.ts` is one. There is no route without its check: a
 * route that admitted every call would let a detached session's calls through.
 */
export interface SessionRoute {
    readonly transport: TransportShape;
    /** `undefined` for the connection's own session, which every transport has. */
    readonly session: SessionId | undefined;
    /**
     * Runs when a call runs, before anything is sent: a session that was detached admits
     * nothing (`session-closed`), and one that waits for its start waits here. Its type is the
     * check of a `Route`, so the two cannot drift apart.
     */
    readonly admit: Route["admit"];
    /** The session's admission as plain code, run again where the call is written (decision 33). */
    readonly recheck?: Route["recheck"];
    /** The client's request timeout, which bounds the wait for a connection (`admittedWithin`). */
    readonly requestTimeout?: Route["requestTimeout"];
}

/** A status from which the connection will not become ready by waiting: ready, or gone. */
const settled = (status: ConnectionStatus): boolean =>
    status === "connected" || status === "closed";

/**
 * Waits, interruptibly, until the transport has a connection or has none to wait for. A call
 * that must not be interrupted half-way, a `begin`, a registration of a live query or its
 * restart, waits here first, so that only the span from written to answered is uninterruptible
 * (decision 21), and a caller's timeout or interruption still ends a wait for a connection that
 * never comes. A transport's `changes` gives its current status first, so a change between the
 * two reads is not missed. A connection that drops after this wait and before the call is
 * written is the transport's to report: its call fails as not sent.
 */
export const untilConnected = (transport: TransportShape): Effect.Effect<void> =>
    Effect.flatMap(transport.status.current, (status) =>
        settled(status)
            ? Effect.void
            : Stream.runDrain(Stream.takeUntil(transport.status.changes, settled)),
    );

/**
 * The session's admission, then the wait for a connection (`untilConnected`), within the
 * client's request timeout, as the wait inside a call is (decision 19): a caller's `begin` or
 * registration that finds no connection fails as not sent at the limit, `SurrealTimeoutError`
 * with `sent: false`, instead of waiting for ever. Nothing has been written when it fails.
 */
export const admittedWithin = (
    route: SessionRoute,
): Effect.Effect<void, Effect.Error<Route["admit"]> | SurrealTimeoutError<false>> => {
    const wait = Effect.andThen(route.admit, untilConnected(route.transport));
    // The limit of `withRequestTimeout` around the caller, else the configured one.
    return Effect.flatMap(limitOf(route.requestTimeout), (limit) =>
        limit === undefined
            ? wait
            : Effect.timeoutOrElse(wait, {
                  duration: limit,
                  orElse: () => Effect.fail(new SurrealTimeoutError({ sent: false })),
              }),
    );
};

/** The session of a call, as the transport contract takes it: absent for the default session. */
const sessionOf = (route: SessionRoute): { readonly session?: SessionId } =>
    route.session === undefined ? {} : { session: route.session };

// ---------------------------------------------------------------------------------------------
// Repeating a conflict (decision 37)
// ---------------------------------------------------------------------------------------------

/** What one attempt gave that is not a conflict: kept aside while conflicts are repeated. */
type Settled<A, E> =
    | { readonly ok: true; readonly value: A }
    | { readonly ok: false; readonly error: E };

/**
 * Runs `attempt` again, by `schedule`, each time it fails with a transaction conflict, and only
 * then. Call it only around a unit that is one transaction from end to end, so that a conflict
 * means nothing of it was applied: a batch inside `BEGIN` and `COMMIT`, or a whole interactive
 * transaction. A commit whose outcome is unknown is not a conflict and is never repeated. When
 * the schedule gives up, the last attempt's failure is the failure.
 *
 * `ours` says which conflicts the unit itself raised. Only those are repeated: a conflict that the
 * attempt made up, or that came from a call outside the unit, says nothing about the unit, and is
 * the failure as it is. By default every conflict is the unit's, as for a batch, whose one call is
 * the only thing that can fail.
 *
 * `behind` gives the server report behind a failure, if any. A statement's `classify`
 * may return another conflict itself. Only a conflict that `ours` claims is looked behind.
 * Such a failure is repeated as its conflict is. The schedule is given the conflict, and the
 * caller the attempt's own failure, so the error a caller sees is the one it saw without a
 * schedule. By default no failure has one.
 *
 * The schedule takes conflicts, and the attempt can fail with more. So the failures that are not
 * repeated are kept aside as values while the schedule runs, and given back after.
 */
export const retryingConflicts = <A, E, R>(
    attempt: Effect.Effect<A, E, R>,
    schedule: Schedule.Schedule<unknown, TransactionConflict> | undefined,
    ours: (conflict: TransactionConflict) => boolean = () => true,
    behind: (failure: E) => TransactionConflict | undefined = () => undefined,
): Effect.Effect<A, E | TransactionConflict, R> => {
    if (schedule === undefined) return attempt;
    return Effect.suspend(() => {
        // The failure of the attempt that is being repeated for the conflict behind it: what the
        // caller is given if the schedule gives up on that conflict.
        let own: { readonly error: E } | undefined;
        const kept = Effect.matchEffect(attempt, {
            onFailure: (error): Effect.Effect<Settled<A, E>, TransactionConflict> => {
                own = undefined;
                const direct = isTransactionConflict(error);
                if (direct && !ours(error)) return Effect.succeed({ ok: false, error });
                const conflict = behind(error) ?? (direct ? error : undefined);
                if (conflict === undefined) return Effect.succeed({ ok: false, error });
                own = { error };
                return Effect.fail(conflict);
            },
            onSuccess: (value): Effect.Effect<Settled<A, E>, TransactionConflict> =>
                Effect.succeed({ ok: true, value }),
        });
        const settled = Effect.catch(
            Effect.retry(kept, schedule),
            (conflict): Effect.Effect<Settled<A, E>, TransactionConflict> =>
                own === undefined
                    ? Effect.fail(conflict)
                    : Effect.succeed({ ok: false, error: own.error }),
        );
        return Effect.flatMap(
            settled,
            (last): Effect.Effect<A, E> =>
                last.ok ? Effect.succeed(last.value) : Effect.fail(last.error),
        );
    });
};

// ---------------------------------------------------------------------------------------------
// transaction([...]): several queries as one request
// ---------------------------------------------------------------------------------------------

/** The type of a session's `transaction`, as `Session` declares it. */
export type Batch = (
    queries: ReadonlyArray<string | BoundQuery>,
    options?: TransactionOptions,
) => Effect.Effect<ReadonlyArray<unknown>, CallFailure>;

const none: ReadonlyArray<unknown> = Object.freeze([]);

/**
 * The queries as one, inside `BEGIN` and `COMMIT`. Each query is on lines of its own, so that a
 * line comment at the end of one cannot swallow the `;` that ends it (2.2.2,
 * `sdk/src/internal/transaction.ts:77-80`). Bindings travel with their query, and a name given
 * two values is refused by `render` before anything is sent.
 */
const wrapped = (queries: ReadonlyArray<string | BoundQuery>): BoundQuery =>
    queries
        .reduce<BoundQuery>(
            (whole, query) => whole.append(query).append("\n;\n"),
            new BoundQuery("BEGIN;\n"),
        )
        .append("COMMIT;");

/**
 * Why a batch was refused before it was sent: a query of it, at `index`, holds a `RETURN`
 * (ruling 13, as 2.2.2's `assertTransactionSafe` refused it, `sdk/src/internal/compose-queries.ts`).
 *
 * - `return-before-end`: another statement follows it, in its query or a later one. On 3.3.5
 *   a `RETURN` can end the transaction and commit without running later statements.
 * - `return-replaces-results`: before SurrealDB 3.0 a `RETURN` replaces the results of the
 *   statements before it, so what is left cannot be matched to the queries. Refused even last.
 *
 * On servers without a known 4.x handshake, an escaping block return can also end a batch.
 */
export interface ReturnInBatch {
    readonly reason: "return-before-end" | "return-replaces-results";
    readonly index: number;
}

type ReturnMode = "replace" | "early" | "value";

// A transport without a negotiated version retains the conservative statement check.
// Top-level RETURN tests alone do not establish nested block behavior.
const returnMode = (transport: BatchTransport): ReturnMode => {
    if (!transport.supports("transactions")) return "replace";
    const version = transport[batchVersion]?.();
    return version !== undefined && isVersionSupported(version, "4.0.0") ? "value" : "early";
};

const refusal = (
    texts: ReadonlyArray<string>,
    mode: ReturnMode,
): SurrealEncodeError | undefined => {
    const cause = returnIn(texts, mode);
    return cause === undefined
        ? undefined
        : new SurrealEncodeError({ path: `queries[${cause.index}]`, cause });
};

/** The first `RETURN` of `queries` that the batch cannot run as the caller wrote it. */
const returnIn = (queries: ReadonlyArray<string>, mode: ReturnMode): ReturnInBatch | undefined => {
    let returned: number | undefined;
    for (const [index, query] of queries.entries()) {
        for (const keyword of (mode === "value" ? leadingKeywords : transactionKeywords)(query)) {
            if (keyword === "RETURN" && mode === "replace") {
                return Object.freeze({ reason: "return-replaces-results", index });
            }
            if (returned !== undefined) {
                return Object.freeze({ reason: "return-before-end", index: returned });
            }
            if (keyword === "RETURN") returned = index;
        }
    }
    return undefined;
};

/**
 * Builds a session's `transaction`. It sends one `query` call: the queries joined and wrapped in
 * `BEGIN` and `COMMIT`, so the server applies all of them or none, and it works over every
 * transport, HTTP included. Its answer is the result of each statement of the queries, without
 * the `BEGIN` and the `COMMIT`.
 *
 * A failure is the server's failure that caused it, not the failure the server reports for
 * every other statement of a failed transaction. With `retryConflicts`, a conflict sends the
 * whole batch again: it was one transaction, and the server applied none of it.
 *
 * A query that holds its own `BEGIN`, `COMMIT` or `CANCEL`, or a long form of one, is refused
 * before anything is sent, with `SurrealEncodeError` whose cause is a `TransactionControl`: a
 * `COMMIT` among the queries would apply what came before it, and a failure or a repeat after it
 * would not undo that. This is the one reading of SurrealQL text the SDK makes, as 2.2.2 made it
 * (decision 11): statement heads, including block returns that can end the batch
 * (`statements.ts`).
 */
export const transactionOn =
    (route: SessionRoute): Batch =>
    (queries, options) =>
        operation("transaction")(function* () {
            yield* annotate({ statements: queries.length });
            // Nothing to do is atomic already, and nothing is sent for it.
            if (queries.length === 0) return none;
            const texts = queries.map((query) => (typeof query === "string" ? query : query.query));
            const control = controlIn(texts);
            if (control !== undefined) {
                return yield* Effect.fail(
                    new SurrealEncodeError({ path: `queries[${control.index}]`, cause: control }),
                );
            }
            // Admitted first: the version is known only once a background start has ended,
            // which admission waits for (B-R07.1). Nothing is sent by it.
            yield* route.admit;
            // Before 3.0, the version that gates interactive transactions, a `RETURN` replaces
            // the results before it (ruling 13).
            const admitted = returnMode(route.transport);
            const returned = refusal(texts, admitted);
            if (returned !== undefined) return yield* Effect.fail(returned);
            // A reconnect may change how the server treats a RETURN between admission
            // and a write, including a conflict retry. Re-scan only on a change.
            const check = () => {
                const current = returnMode(route.transport);
                return current === admitted ? undefined : refusal(texts, current);
            };
            const { query, bindings } = yield* render(wrapped(queries));
            const once = Effect.gen(function* () {
                yield* route.admit;
                const changed = check();
                if (changed !== undefined) return yield* Effect.fail(changed);
                const call: BatchCall = {
                    [batchCheck]: check,
                    method: "query",
                    params: [query, bindings],
                    ...sessionOf(route),
                };
                // The session's check goes with the call, made again where it is written: a batch
                // queued while its session closed is refused unsent (decision 33).
                const recheck = route.recheck;
                // A limit of `withRequestTimeout` replaces the transport's (ruling 2).
                const override = yield* Effect.service(CurrentRequestTimeout);
                const timed = override === undefined ? call : { ...call, timeout: override };
                const raw = yield* recheck === undefined
                    ? route.transport.request(timed)
                    : route.transport.request({ ...timed, recheck });
                const answers = yield* resultsOf(raw);
                // From 3.0 on, the server answers for the `BEGIN` and the `COMMIT` too, and keeps
                // the results of the statements before a `RETURN`: the same version that gates
                // interactive transactions (`sdk/src/internal/transaction.ts:14-35`).
                const ends = route.transport.supports("transactions") ? 1 : 0;
                if (answers.length < ends * 2) {
                    return yield* Effect.fail(
                        new SurrealProtocolError({ reason: "unexpected-answer", cause: raw }),
                    );
                }
                return Object.freeze(answers.slice(ends, answers.length - ends));
            });
            return yield* retryingConflicts(once, options?.retryConflicts);
        })();

// ---------------------------------------------------------------------------------------------
// withTransaction: an interactive transaction
// ---------------------------------------------------------------------------------------------

/**
 * The lease of one interactive transaction: an identity, and nothing else. A call of the
 * transaction checks, when it runs, that its own lease is among those its context holds, by
 * reference, and that the lease is still open. Whether it is open is kept where only the
 * transaction can change it, beside the lease, not on it.
 */
class LeaseRecord {
    readonly #lease = true;

    constructor() {
        Object.freeze(this);
    }

    /** True for every lease this module made. It reads a private field. */
    get genuine(): boolean {
        return this.#lease;
    }
}

/**
 * What the requirement of a transaction's calls holds at run time: the lease of every
 * transaction whose body is running around the call, its own first. A body nested in another
 * holds both, so the outer transaction's calls still run inside it.
 */
type Leases = ReadonlyArray<LeaseRecord>;

/**
 * Every list of leases this module made, and nothing else. The key of the service is a string,
 * so a service of the caller's under the same key is met by the same requirement; a call checks
 * that what it is given is one of these before it reads it (review finding F28).
 */
const issued = new WeakSet<Leases>();

/**
 * The service behind `Transaction<Region>`. Its string key is one for every transaction: the
 * leases it holds tell transactions apart. Keyed at the region's bound, so that providing it
 * removes from a body's requirements exactly what `WithTransaction` removes.
 */
const TransactionService = Context.Service<Transaction<RegionBound>, Leases>(
    "surrealdb/Transaction",
);

const handles = new WeakSet<object>();

/**
 * Whether the Effect SDK issued this exact handle to a transaction body. An
 * adapter taking an untyped argument can refuse a session or a copy before
 * calling it. This observation does not narrow the region or establish that
 * the lease is still open. Every handle operation checks its own lease.
 */
export const isTransactionHandle = (value: unknown): boolean =>
    typeof value === "object" && value !== null && handles.has(value);

/**
 * Whether this Effect runs with the SDK context of an interactive transaction body.
 * A library can use this to refuse opening a second transaction. A captured context
 * can still contain a revoked lease. Only a call on the handle can check admission.
 * This observation supplies no transaction, session or right to issue a call.
 */
export const inTransactionScope: Effect.Effect<boolean> = Effect.map(
    Effect.serviceOption(TransactionService),
    (held) => Option.isSome(held) && issued.has(held.value),
);

/**
 * Where the calls of one transaction go: its client's transport, its session, the transaction,
 * and its check. It is a `Route` of `Route.ts` whose transaction is known, so the handle is the
 * session's own calls (`queryable`) on it, and a transaction's calls are sent the one way every
 * other call is.
 *
 * `admit` runs when a call runs, before anything is sent, and before each row a stream gives: it
 * fails with `SurrealUsageError` of reason `session-closed` when the session was detached, and
 * `transaction-ended` unless the call's context holds the transaction's lease and the lease is
 * open (`transaction-revoked` in `v3/TYPES.md`).
 */
export interface TransactionCalls {
    readonly transport: TransportShape;
    readonly session: SessionId | undefined;
    readonly transaction: TransactionId;
    readonly admit: Route["admit"];
    /**
     * The admission again, as plain code, for the transport to run in the turn it writes the
     * call (decision 33): a call that waited for a connection is refused `session-closed` when
     * its session was detached, and `transaction-ended` when its transaction ended meanwhile.
     */
    readonly recheck: NonNullable<Route["recheck"]>;
}

/**
 * Builds the handle of a transaction from its route, generic in the region, which only the body
 * sees. `partsOn` (`parts.ts`) gives the session's own calls; a test can give fewer.
 */
export type HandleOf = <Region>(calls: TransactionCalls) => TransactionHandle<Region>;

/** A new error for each failure, so that no two failures share one value (review finding F39). */
const transactionEnded = () => new SurrealUsageError({ reason: "transaction-ended" });
const otherConnection = () => new SurrealUsageError({ reason: "other-connection" });

/**
 * The handle, with every failure of a call made through it shown to `observe` first, unchanged.
 * Each member that is a function is called as it is; when it gives an Effect or a Stream, its
 * failure is observed, so a conflict in a streamed query of the handle is repeated as a call's is.
 *
 * A `Proxy` keeps the handle's type exactly: the members are generic and overloaded, and only
 * their failures are tapped, which changes neither what they take nor what they give. Its target
 * is a copy of the handle, as a proxy of a frozen object must give each member unchanged, and
 * every write to it is refused, so the caller is given nothing it could change (decision 35).
 */
const observed = <H extends object>(
    handle: H,
    observe: <A, E, R>(call: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
    observeStream: (error: unknown) => Effect.Effect<void>,
): H =>
    new Proxy(
        { ...handle },
        {
            set: () => false,
            defineProperty: () => false,
            deleteProperty: () => false,
            setPrototypeOf: () => false,
            get: (target, key) => {
                const member: unknown = Reflect.get(target, key);
                if (typeof member !== "function") return member;
                return (...args: ReadonlyArray<unknown>) => {
                    const result: unknown = Reflect.apply(member, target, args);
                    if (Effect.isEffect(result)) return observe(result);
                    return Stream.isStream(result)
                        ? Stream.tapError(result, observeStream)
                        : result;
                };
            },
        },
    );

/**
 * A commit that was written and not acknowledged, by its delivery (`deliveryOf`): the connection
 * ended under it, its timeout passed after it was sent, or its answer could not be read, as a
 * frame or as an HTTP response (review finding F16). Whether the transaction was applied is not
 * known. The failure is given back narrowed to what such a commit can have as its cause, by the
 * compiler's reading of each tag, and only when the delivery table says it is unknown too.
 */
const unacknowledged = (error: RequestFailure): OutcomeUnknownCause | undefined => {
    if (deliveryOf(error) !== "outcome-unknown") return undefined;
    switch (error._tag) {
        case "SurrealCallTerminatedError":
        case "SurrealProtocolError":
        case "SurrealHttpError":
            return error;
        case "SurrealTimeoutError":
            return error.sent ? error : undefined;
        default:
            error satisfies Exclude<RequestFailure, OutcomeUnknownCause | SurrealTimeoutError>;
            return undefined;
    }
};

/** Each execution of a handle call has its own report key, including parallel executions. */
const CurrentCall = Context.Reference<object | undefined>("surrealdb/TransactionCall", {
    defaultValue: () => undefined,
});

/**
 * Builds a session's `withTransaction`, given the route of the session's calls and how the
 * session builds a handle.
 *
 * `begin` and `commit` run uninterruptibly (decision 21). The body runs interruptibly, with the
 * requirement of its transaction met. When the body ends, its lease ends first, before `commit`
 * or `cancel` is sent, so a call that the body left behind and that runs later fails with
 * `SurrealUsageError` before anything is sent (decision 33). A body that succeeds is committed.
 * One that fails or is interrupted is cancelled, and so is one whose caller was interrupted
 * while `begin` was waiting: the transaction began, and is cancelled when the answer comes. The
 * `cancel` is tried once, with a time limit, and a failure is logged: the body's own failure is
 * what the caller gets.
 *
 * A commit that was written and not acknowledged fails with
 * `SurrealTransactionOutcomeUnknownError`, which is never repeated: read back before trying
 * again. A commit that was never sent tries the `cancel` too. With `retryConflicts`, a conflict
 * that a call on the handle or the commit raised runs the whole of it again, body and all: a
 * conflict of the transaction means the server applied none of it (decision 37). A conflict the
 * body made itself, one of a call on the session rather than the handle, and one that the
 * caller's decoder or hook made after the server answered success, are not repeated. A call on
 * the handle that fails with another error while the server reports a conflict for it, as a
 * statement's does when its `classify` gives the conflict an error of its own, is the
 * transaction's conflict too: the body runs again, and if the schedule gives up the failure is
 * that call's own.
 *
 * An operation refuses a `Capability.Transactions` of another connection than its client's, with
 * `SurrealUsageError` of reason `other-connection`, before anything is sent (decision 30).
 */
export const withTransactionOn =
    (route: SessionRoute, handleOf: HandleOf): WithTransaction =>
    (body, options) =>
        operation("withTransaction")(function* () {
            const transactions = yield* Capability.Transactions;
            if (transactions.connection !== route.transport.connection) {
                return yield* Effect.fail(otherConnection());
            }
            const cancel = (transaction: TransactionId) =>
                tryOnce("cancel", transactions.cancel(transaction, route.session));
            // Only this attempt's failures authorize a retry. A body can keep and rethrow
            // an earlier error, including the very same conflict instance (decision 37).
            const schedule = options?.retryConflicts;
            // A shared error that also represents a non-conflict is ambiguous. Remember that
            // refusal for the whole attempt, whichever of the two calls finishes first.
            type Evidence = { failures?: WeakMap<object, TransactionConflict | null> };
            let evidence: Evidence = {};
            const record = (
                seen: Evidence,
                error: unknown,
                conflict: TransactionConflict | undefined,
            ) => {
                if (typeof error !== "object" || error === null) return;
                seen.failures ??= new WeakMap();
                const failures = seen.failures;
                if (failures.get(error) !== null) failures.set(error, conflict ?? null);
            };
            const reportedFor = (failure: unknown) =>
                typeof failure === "object" && failure !== null
                    ? (evidence.failures?.get(failure) ?? undefined)
                    : undefined;
            // The wire failure belongs to this execution alone. Concurrent calls and the
            // decoder of a successful reply must never inherit another call's conflict.
            let reports: WeakMap<object, TransactionConflict> | undefined;
            const report = (error: unknown): Effect.Effect<void> =>
                isTransactionConflict(error)
                    ? Effect.map(Effect.service(CurrentCall), (key) => {
                          if (key === undefined) return;
                          reports ??= new WeakMap();
                          reports.set(key, error);
                      })
                    : Effect.void;
            const observe = <A, E, R>(call: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
                Effect.suspend(() => {
                    const key = {};
                    const seen = evidence;
                    return Effect.tapError(Effect.provideService(CurrentCall)(key)(call), (error) =>
                        Effect.sync(() => record(seen, error, reports?.get(key))),
                    );
                });
            const observeReported =
                (seen: Evidence) =>
                (error: unknown): Effect.Effect<void> =>
                    Effect.sync(() =>
                        record(seen, error, isTransactionConflict(error) ? error : undefined),
                    );
            const answered = (call: Call, raw: unknown): Effect.Effect<void> =>
                (call.method === "query" || call.method === "gql") && !allSucceeded(raw)
                    ? Effect.catch(Effect.asVoid(resultsOf(raw)), report)
                    : Effect.void;
            function request(
                call: CheckedCall,
            ): Effect.Effect<unknown, RequestFailure | SurrealUsageError>;
            function request(call: Call): Effect.Effect<unknown, RequestFailure>;
            function request(
                call: Call | CheckedCall,
            ): Effect.Effect<unknown, RequestFailure | SurrealUsageError> {
                const sent =
                    "recheck" in call
                        ? route.transport.request(call)
                        : route.transport.request(call);
                return Effect.tap(Effect.tapError(sent, report), (raw) => answered(call, raw));
            }
            // The transport the handle's calls go to: the session's, with each answer read for a
            // conflict the server reported, before the caller's decoder sees it.
            const reporting: TransportShape =
                schedule === undefined
                    ? route.transport
                    : Object.freeze({ ...route.transport, request });
            const commit = (transaction: TransactionId) =>
                Effect.catch(
                    Effect.tapError(
                        transactions.commit(transaction, route.session),
                        observeReported(evidence),
                    ),
                    (
                        error,
                    ): Effect.Effect<
                        never,
                        RequestFailure | SurrealTransactionOutcomeUnknownError
                    > => {
                        const cause = unacknowledged(error);
                        return cause !== undefined
                            ? Effect.fail(new SurrealTransactionOutcomeUnknownError({ cause }))
                            : deliveryOf(error) === "never-sent"
                              ? Effect.andThen(cancel(transaction), Effect.fail(error))
                              : Effect.fail(error);
                    },
                );
            const once = Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                    evidence = {};
                    // A detached session begins nothing. Waiting for the session's start, and for
                    // a connection, can be interrupted: only the begin itself cannot.
                    const began = yield* Clock.currentTimeMillis;
                    yield* restore(admittedWithin(route));
                    // The `begin` carries the session's check, made again where it is written, and
                    // the client's request timeout as its deadline.
                    const recheck = route.recheck;
                    // What is left of the deadline after the wait: one deadline covers both.
                    const configured = yield* limitOf(route.requestTimeout);
                    const limit =
                        configured === undefined
                            ? undefined
                            : Option.getOrUndefined(
                                  Option.map(Duration.fromInput(configured), Duration.toMillis),
                              );
                    const waited = (yield* Clock.currentTimeMillis) - began;
                    const deadline =
                        limit === undefined
                            ? {}
                            : { timeout: Duration.millis(Math.max(0, limit - waited)) };
                    const transaction = yield* recheck === undefined
                        ? transactions.begin(route.session, deadline)
                        : transactions.begin(route.session, { ...deadline, recheck });
                    const lease = new LeaseRecord();
                    let open = true;
                    const around = yield* Effect.serviceOption(TransactionService);
                    // Only a list this module made is one of the transactions around this one.
                    const leases: Leases = Object.freeze([
                        lease,
                        ...(Option.isSome(around) && issued.has(around.value) ? around.value : []),
                    ]);
                    issued.add(leases);
                    const admit = Effect.andThen(
                        route.admit,
                        Effect.flatMap(
                            Effect.serviceOption(TransactionService),
                            (held): Effect.Effect<void, SurrealUsageError> =>
                                open &&
                                Option.isSome(held) &&
                                issued.has(held.value) &&
                                held.value.includes(lease)
                                    ? Effect.void
                                    : Effect.fail(transactionEnded()),
                        ),
                    );
                    const calls = handleOf<RegionBound>(
                        Object.freeze({
                            transport: reporting,
                            ...(schedule === undefined ? {} : { observeInvocation: observe }),
                            session: route.session,
                            transaction,
                            admit,
                            recheck: () =>
                                route.recheck?.() ?? (open ? undefined : transactionEnded()),
                        }),
                    );
                    // The ordinary handle already refuses writes. Only a retry schedule needs
                    // the proxy that observes calls and streams.
                    const handle =
                        schedule === undefined
                            ? Object.freeze(calls)
                            : observed(calls, observe, observeReported(evidence));
                    handles.add(handle);
                    // A body that throws before it gives its Effect fails here, as a defect, and
                    // is cancelled like any other failure.
                    const exit = yield* Effect.exit(
                        restore(
                            Effect.provideService(TransactionService)(leases)(
                                Effect.suspend(() => body(handle)),
                            ),
                        ),
                    );
                    // The lease ends before commit or cancel is sent.
                    open = false;
                    if (Exit.isFailure(exit)) {
                        yield* cancel(transaction);
                        return yield* exit;
                    }
                    yield* commit(transaction);
                    return exit.value;
                }),
            );
            return yield* retryingConflicts(
                once,
                schedule,
                (conflict) => reportedFor(conflict) !== undefined,
                reportedFor,
            );
        })();

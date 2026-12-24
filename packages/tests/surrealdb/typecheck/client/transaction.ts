/**
 * Type tests of both transaction shapes as `Transaction.ts` implements them (decisions 12, 33
 * and 37). Nothing here runs.
 *
 * The session is the `client` lane's, and gains each shape from `Transaction.ts`. So what it gains
 * must be exactly the type `Session` declares, with its exact error union, and it must not be
 * built from a plain string where the transport and the session belong.
 */
import { Effect, Schedule, type Types } from "effect";
import type { SessionId } from "../../../../sdk/src/Brand.ts";
import type * as Capability from "../../../../sdk/src/Capability.ts";
import {
    type CallFailure,
    isTransactionConflict,
    type SurrealNotFoundError,
    type SurrealUsageError,
    type TransactionConflict,
} from "../../../../sdk/src/errors.ts";
import type { Route } from "../../../../sdk/src/Route.ts";
import type { Session } from "../../../../sdk/src/Session.ts";
import {
    type Batch,
    type HandleOf,
    retryingConflicts,
    type SessionRoute,
    type TransactionCalls,
    type TransactionFailure,
    type TransactionHandle,
    transactionOn,
    type WithTransaction,
    withTransactionOn,
} from "../../../../sdk/src/Transaction.ts";
import type { TransportShape } from "../../../../sdk/src/transport/Transport.ts";

declare const transport: TransportShape;
declare const session: SessionId;
declare const admit: Effect.Effect<void, SurrealUsageError>;
const route: SessionRoute = { transport, session, admit };

// ---------------------------------------------------------------------------------------------
// transaction([...]) is the type the session declares
// ---------------------------------------------------------------------------------------------

export const batchIsTheSessionsShape: Types.Equals<Batch, Session["transaction"]> = true;
export const batchFits: Session["transaction"] = transactionOn(route);

const sent = transactionOn(route)(["RETURN 1"], { retryConflicts: Schedule.recurs(3) });
export const batchFailsWithCallFailure: Types.Equals<Effect.Error<typeof sent>, CallFailure> = true;
export const batchNeedsNothing: Types.Equals<Effect.Services<typeof sent>, never> = true;
export const batchAnswersUnknown: Types.Equals<
    Effect.Success<typeof sent>,
    ReadonlyArray<unknown>
> = true;

// @ts-expect-error a session is a sealed id that only the SDK makes, never a plain string
export const plainSession: SessionRoute = { transport, session: "s-1", admit };

// @ts-expect-error a route needs a transport: an object that only names a session is not one
export const noTransport: SessionRoute = { session, admit };

// ---------------------------------------------------------------------------------------------
// Repeating a conflict (decision 37)
// ---------------------------------------------------------------------------------------------

// The schedule is given conflicts, and nothing else: one that reads another error does not fit.
declare const onNotFound: Schedule.Schedule<unknown, SurrealNotFoundError>;
export const scheduleOfOtherErrors = transactionOn(route)(["RETURN 1"], {
    // @ts-expect-error a schedule of retryConflicts is given conflicts, not any other failure
    retryConflicts: onNotFound,
});

// A schedule that reads the conflict it is given fits, and so does one that reads nothing.
declare const onConflict: Schedule.Schedule<unknown, TransactionConflict>;
export const scheduleOfConflicts = transactionOn(route)(["RETURN 1"], {
    retryConflicts: onConflict,
});

// Repeating adds only the conflict to what an attempt can fail with, and changes nothing else.
declare const attempt: Effect.Effect<number, SurrealNotFoundError, "needs">;
const repeated = retryingConflicts(attempt, Schedule.recurs(1));
export const repeatedFailure: Types.Equals<
    Effect.Error<typeof repeated>,
    SurrealNotFoundError | TransactionConflict
> = true;
export const repeatedNeeds: Types.Equals<Effect.Services<typeof repeated>, "needs"> = true;
export const repeatedAnswer: Types.Equals<Effect.Success<typeof repeated>, number> = true;

// A failure with the server's conflict behind it, as a call whose statement's `classify` gave the
// conflict another error, is repeated too, and changes nothing a caller sees: the failures are
// the attempt's own and the conflict, as without it.
declare const refused: { readonly _tag: "Refused"; readonly conflict: TransactionConflict };
declare const classifying: Effect.Effect<number, typeof refused, "needs">;
const lookedBehind = retryingConflicts(
    classifying,
    Schedule.recurs(1),
    () => true,
    (failure) => failure.conflict,
);
export const lookedBehindFailure: Types.Equals<
    Effect.Error<typeof lookedBehind>,
    typeof refused | TransactionConflict
> = true;
export const lookedBehindNeeds: Types.Equals<Effect.Services<typeof lookedBehind>, "needs"> = true;
export const lookedBehindAnswer: Types.Equals<Effect.Success<typeof lookedBehind>, number> = true;

export const behindIsAConflict = retryingConflicts(
    classifying,
    Schedule.recurs(1),
    () => true,
    // @ts-expect-error what is behind a failure is the server's conflict or nothing: the schedule is given conflicts alone
    (failure) => failure._tag,
);

// ---------------------------------------------------------------------------------------------
// withTransaction is the type the session declares, and its handle is built for any region
// ---------------------------------------------------------------------------------------------

declare const handleOf: HandleOf;
export const interactiveIsTheSessionsShape: Types.Equals<
    WithTransaction,
    Session["withTransaction"]
> = true;
export const interactiveFits: Session["withTransaction"] = withTransactionOn(route, handleOf);

// An error the body makes from a call's failure is the body's own, which `retryConflicts` does
// not repeat: it is repeated around the transaction, as the README shows.
class Conflict {
    readonly _tag = "Conflict";
}
class Failed {
    readonly _tag = "Failed";
    constructor(readonly cause: unknown) {}
}
const toDomainError = (error: unknown) =>
    isTransactionConflict(error) ? new Conflict() : new Failed(error);
export const repeatedAround: Effect.Effect<
    ReadonlyArray<unknown>,
    Conflict | Failed | TransactionFailure,
    Capability.Transactions
> = withTransactionOn(
    route,
    handleOf,
)((tx) => tx.query("UPDATE a").pipe(Effect.mapError(toDomainError))).pipe(
    Effect.retry({ while: (error) => error._tag === "Conflict", times: 3 }),
);

// A handle is built generic in the region, which only the body can see: a builder of the handle
// of one region it chose is not a builder of the handle of every region.
declare const handleOfOne: (calls: TransactionCalls) => TransactionHandle<"chosen">;
// @ts-expect-error a handle is built for the body's own region, not for a region the builder chose
export const fixedRegion: HandleOf = handleOfOne;

// The route of a transaction is a route of the session's own calls, whose transaction is known:
// the handle is the session's calls on it, so there is no second way to send them.
declare const calls: TransactionCalls;
export const transactionRouteIsARoute: Route = calls;
export const transactionCheckFails: Types.Equals<
    Effect.Error<TransactionCalls["admit"]>,
    Effect.Error<Route["admit"]>
> = true;
export const transactionCheckNeedsNothing: Types.Equals<
    Effect.Services<TransactionCalls["admit"]>,
    never
> = true;

// @ts-expect-error the route of a transaction names its transaction: a route outside one is not one
export const noTransaction: TransactionCalls = { ...route, transaction: undefined };

declare const sessionRoute: Route;
// @ts-expect-error a transaction id is sealed: only the server's answer to `begin` makes one
export const plainTransaction: TransactionCalls = { ...sessionRoute, transaction: "t-1" };

// ---------------------------------------------------------------------------------------------
// The session's check (`session-closed`): a session's route carries it
// ---------------------------------------------------------------------------------------------

// The client's own route fits as it is.
export const clientRouteFits: SessionRoute = sessionRoute;

// @ts-expect-error a session's route carries its check: one without it would admit every call
export const uncheckedIsNotARoute: SessionRoute = { transport, session };

// The check of a session's route and of a transaction's is the check of a `Route`, so the three
// cannot drift apart, and whatever it fails with is a failure every call already declares.
export const sessionCheckIsTheRoutes: Types.Equals<SessionRoute["admit"], Route["admit"]> = true;
export const transactionCheckIsTheRoutes: Types.Equals<TransactionCalls["admit"], Route["admit"]> =
    true;
export const checkFailsWithACallFailure: Types.Equals<
    Effect.Error<Route["admit"]> extends CallFailure ? true : false,
    true
> = true;

// ---------------------------------------------------------------------------------------------
// What 2.2.2 refused when it ran, and 3.0 does not compile (`unit/transaction.test.ts`)
// ---------------------------------------------------------------------------------------------

// @ts-expect-error a batch is a list of queries: 2.2.2 refused anything else when it ran
export const notAList = transactionOn(route)("RETURN 1");

// @ts-expect-error each query of a batch is text or a `BoundQuery`: 2.2.2 named the input it refused
export const notAQuery = transactionOn(route)(["RETURN 1", 2]);

// @ts-expect-error a conflict is repeated by a schedule of conflicts, not by `true` and the connection's defaults
export const retryShorthand = transactionOn(route)(["RETURN 1"], { retryConflicts: true });

// @ts-expect-error what is repeated is decided by the schedule, not by a predicate of any error
export const retryPredicate = transactionOn(route)(["RETURN 1"], { retryable: () => true });

// @ts-expect-error a transaction runs as its session: there is no other identity for one call
export const runAs = transactionOn(route)(["RETURN 1"], { as: "token" });

declare const handle: TransactionHandle<"region">;
// @ts-expect-error a batch is the session's, not the handle's: it is not part of an open transaction
export const batchInsideATransaction = handle.transaction;

// @ts-expect-error a transaction is not begun inside another's handle
export const nestedOnTheHandle = handle.withTransaction;

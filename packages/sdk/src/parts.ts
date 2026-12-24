/**
 * What a session gains from `Transaction.ts` and `Live.ts`, built from the session's own route.
 *
 * The session is the `client` lane's. It builds its transactions and live queries with
 * `partsOn(route)`, given the route of its own calls, so that every one of them runs the session's
 * check before anything is sent: a session that was detached begins no transaction and registers
 * no live query (`session-closed`), and one that waits for its start waits there.
 *
 * Internal: not exported from the entry.
 */
import * as Effect from "effect/Effect";
import { SurrealUsageError } from "./errors.ts";
import { liveOn } from "./Live.ts";
import { queryable } from "./Query.ts";
import type { SessionParts } from "./Session.ts";
import {
    type HandleOf,
    type SessionRoute,
    type Transaction,
    type TransactionCalls,
    type TransactionHandle,
    transactionOn,
    withTransactionOn,
} from "./Transaction.ts";

/**
 * The handle of a transaction: the session's own calls, on the route of the transaction, so a
 * call on the handle is sent the one way every call is, in the transaction and on its session,
 * and admitted only while the session admits it and the transaction's lease is open.
 */
export const handleOf: HandleOf = <Region>(calls: TransactionCalls): TransactionHandle<Region> =>
    Object.freeze({
        ...queryable<Transaction<Region>>(calls),
        // An old JavaScript caller gets a typed, unsent failure. Admission retains the
        // session-closed and transaction-ended failures after the handle has been revoked.
        run: () =>
            Effect.andThen(
                calls.admit,
                Effect.fail(new SurrealUsageError({ reason: "function-in-transaction" })),
            ),
    });

/**
 * A session's `transaction`, `withTransaction`, `live` and `liveOf`, on the session's route. A
 * `Route` of `Route.ts` is one; its transport, its session and its check are what is read.
 */
export const partsOn = (route: SessionRoute): SessionParts => {
    const { live, liveOf } = liveOn(route);
    return Object.freeze({
        transaction: transactionOn(route),
        withTransaction: withTransactionOn(route, handleOf),
        live,
        liveOf,
    });
};

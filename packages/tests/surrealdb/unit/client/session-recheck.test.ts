/**
 * Row 5 of the third review, the transaction and live query part: a batch transaction, a `begin`
 * and a live registration carry the session's check, so the transport makes it again where it
 * writes the call (decision 33). Here the session closes after the call was admitted and before
 * it is written: the check refuses it, and nothing is written. A `KILL` carries no check.
 */
import { describe, expect, test } from "bun:test";
import { Table } from "@surrealdb/sqon";
import { Effect, Layer, Stream } from "effect";
import type { SessionId, TransactionId } from "../../../../sdk/src/Brand.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import type { SurrealUnsupportedFeatureError } from "../../../../sdk/src/errors.ts";
import { SurrealUsageError } from "../../../../sdk/src/errors.ts";
import { liveOn } from "../../../../sdk/src/Live.ts";
import { handleOf } from "../../../../sdk/src/parts.ts";
import { transactionOn, withTransactionOn } from "../../../../sdk/src/Transaction.ts";
import type {
    BeginOptions,
    Call,
    CheckedBeginOptions,
    CheckedCall,
    RequestFailure,
    TransportShape,
} from "../../../../sdk/src/transport/Transport.ts";
import {
    failureOf,
    ok,
    scriptedLive,
    scriptedTransport,
    sealedSession,
    sealedTransaction,
} from "./tx-live-fakes.ts";

const closed = () => new SurrealUsageError({ reason: "session-closed" });

/**
 * A session that is open when its call is admitted and closed by the time the call is written,
 * and a transport that runs a call's check as it writes it, as every transport does.
 */
const closing = () => {
    let open = true;
    const written: Array<Call> = [];
    const scripted = scriptedTransport(() => Effect.succeed([ok(null), ok("answer"), ok(null)]));
    function request(call: CheckedCall): Effect.Effect<unknown, RequestFailure | SurrealUsageError>;
    function request(call: Call): Effect.Effect<unknown, RequestFailure>;
    function request(
        call: Call | CheckedCall,
    ): Effect.Effect<unknown, RequestFailure | SurrealUsageError> {
        const refused = "recheck" in call ? call.recheck() : undefined;
        if (refused !== undefined) return Effect.fail(refused);
        written.push(call);
        return scripted.shape.request(call);
    }
    const transport: { readonly shape: TransportShape } = {
        shape: Object.freeze({ ...scripted.shape, request }),
    };
    const route = {
        transport: transport.shape,
        session: sealedSession("s-1"),
        admit: Effect.sync(() => {
            open = false;
        }),
        recheck: () => (open ? undefined : closed()),
    };
    return { transport, route, written };
};

describe("row 5: a call of a session that closed before it was written is not written", () => {
    test("a batch transaction is refused session-closed, and nothing is written", async () => {
        const { route, written } = closing();
        const exit = await Effect.runPromise(Effect.exit(transactionOn(route)(["CREATE a"])));
        expect(failureOf(exit)).toStrictEqual(closed());
        expect(written).toHaveLength(0);
    });

    test("a live registration is refused session-closed, and nothing is written", async () => {
        const { transport, route, written } = closing();
        const live = scriptedLive(transport.shape.connection, () => Stream.never);
        const exit = await Effect.runPromise(
            Effect.exit(
                Effect.scoped(
                    Effect.provide(
                        Effect.asVoid(liveOn(route).live(new Table("person"))),
                        Layer.succeed(Capability.Live, live.shape),
                    ),
                ),
            ),
        );
        expect(failureOf(exit)).toStrictEqual(closed());
        expect(written).toHaveLength(0);
    });

    test("a begin is refused session-closed, and nothing is begun", async () => {
        const { transport, route } = closing();
        let begun = 0;
        function begin(
            session: SessionId | undefined,
            options: CheckedBeginOptions,
        ): Effect.Effect<
            TransactionId,
            RequestFailure | SurrealUnsupportedFeatureError | SurrealUsageError
        >;
        function begin(
            session: SessionId | undefined,
            options?: BeginOptions,
        ): Effect.Effect<TransactionId, RequestFailure | SurrealUnsupportedFeatureError>;
        function begin(
            _session: SessionId | undefined,
            options?: BeginOptions | CheckedBeginOptions,
        ): Effect.Effect<
            TransactionId,
            RequestFailure | SurrealUnsupportedFeatureError | SurrealUsageError
        > {
            const refused =
                options !== undefined && "recheck" in options ? options.recheck() : undefined;
            if (refused !== undefined) return Effect.fail(refused);
            begun += 1;
            return Effect.succeed(sealedTransaction("tx-1"));
        }
        const transactions: Capability.TransactionsShape = {
            capability: "transactions",
            connection: transport.shape.connection,
            begin,
            commit: () => Effect.void,
            cancel: () => Effect.void,
        };
        const exit = await Effect.runPromise(
            Effect.exit(
                Effect.scoped(
                    Effect.provide(
                        withTransactionOn(route, handleOf)(() => Effect.void),
                        Layer.succeed(Capability.Transactions, transactions),
                    ),
                ),
            ),
        );
        expect(failureOf(exit)).toStrictEqual(closed());
        expect(begun).toBe(0);
    });
});

/**
 * Row 9 (a) of the third review: `withTransaction` and `live` waited for a connection with no
 * limit, outside the request deadline. The wait is now bounded by the client's request timeout,
 * which the route carries, and fails as not sent at the limit, with nothing sent.
 */
import { describe, expect, test } from "bun:test";
import { Table } from "@surrealdb/sqon";
import {
    Duration,
    Effect,
    Exit,
    Fiber,
    Layer,
    Option,
    type Scope,
    Stream,
    SubscriptionRef,
} from "effect";
import * as TestClock from "effect/testing/TestClock";
import type { SessionId, TransactionId } from "../../../../sdk/src/Brand.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import {
    SurrealTimeoutError,
    type SurrealUnsupportedFeatureError,
    type SurrealUsageError,
} from "../../../../sdk/src/errors.ts";
import { liveOn } from "../../../../sdk/src/Live.ts";
import { handleOf } from "../../../../sdk/src/parts.ts";
import { withTransactionOn } from "../../../../sdk/src/Transaction.ts";
import type {
    BeginOptions,
    CheckedBeginOptions,
    ConnectionStatus,
    RequestFailure,
} from "../../../../sdk/src/transport/Transport.ts";
import {
    failureOf,
    ok,
    scriptedLive,
    scriptedTransactions,
    scriptedTransport,
    sealedSession,
    sealedTransaction,
} from "./tx-live-fakes.ts";

/** A client whose connection stays `connecting`, and whose route has a request timeout. */
const connecting = Effect.gen(function* () {
    const status = yield* SubscriptionRef.make<ConnectionStatus>("connecting");
    const transport = scriptedTransport(() => Effect.succeed([ok(null)]), undefined, {
        current: SubscriptionRef.get(status),
        changes: SubscriptionRef.changes(status),
    });
    const transactions = scriptedTransactions(transport.shape.connection);
    const live = scriptedLive(transport.shape.connection, () => Stream.never);
    const route = {
        transport: transport.shape,
        session: sealedSession("s-1"),
        admit: Effect.void,
        requestTimeout: "1 second",
    } as const;
    const capabilities = Layer.mergeAll(
        Layer.succeed(Capability.Transactions, transactions.shape),
        Layer.succeed(Capability.Live, live.shape),
        TestClock.layer(),
    );
    return {
        transport,
        transactions,
        withTransaction: withTransactionOn(route, handleOf),
        operations: liveOn(route),
        capabilities,
    };
});

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
    Effect.runPromise(Effect.exit(Effect.scoped(effect)));

describe("row 9 (a): the wait for a connection is within the request deadline", () => {
    test("withTransaction fails as not sent at the limit, and begins nothing", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const client = yield* connecting;
                return yield* Effect.provide(
                    Effect.gen(function* () {
                        const fiber = yield* Effect.forkScoped(
                            Effect.exit(client.withTransaction((tx) => tx.query("RETURN 1"))),
                            { startImmediately: true },
                        );
                        yield* TestClock.adjust("999 millis");
                        const early = client.transactions.steps.length;
                        yield* TestClock.adjust("1 millis");
                        const outcome = yield* Fiber.join(fiber);
                        return { early, outcome, steps: client.transactions.steps.length };
                    }),
                    client.capabilities,
                );
            }),
        );
        if (!Exit.isSuccess(exit)) throw new Error("the test itself failed");
        expect(exit.value.early).toBe(0);
        expect(failureOf(exit.value.outcome)).toStrictEqual(
            new SurrealTimeoutError({ sent: false }),
        );
        expect(exit.value.steps).toBe(0);
    });

    test("live fails as not sent at the limit, and registers nothing", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const client = yield* connecting;
                return yield* Effect.provide(
                    Effect.gen(function* () {
                        const fiber = yield* Effect.forkScoped(
                            Effect.exit(Effect.asVoid(client.operations.live(new Table("person")))),
                            { startImmediately: true },
                        );
                        yield* TestClock.adjust("1 second");
                        const outcome = yield* Fiber.join(fiber);
                        return { outcome, sent: client.transport.calls.length };
                    }),
                    client.capabilities,
                );
            }),
        );
        if (!Exit.isSuccess(exit)) throw new Error("the test itself failed");
        expect(failureOf(exit.value.outcome)).toStrictEqual(
            new SurrealTimeoutError({ sent: false }),
        );
        expect(exit.value.sent).toBe(0);
    });
});

describe("row 9 (a): the begin is given what is left of the deadline after the wait", () => {
    test("a connection after 600 ms of a 1 second limit gives the begin 400 ms", async () => {
        const given: Array<Duration.Input | undefined> = [];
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
            options?: BeginOptions,
        ): Effect.Effect<TransactionId, RequestFailure | SurrealUnsupportedFeatureError> {
            given.push(options?.timeout);
            return Effect.succeed(sealedTransaction("tx-1"));
        }
        const exit = await run(
            Effect.gen(function* () {
                const status = yield* SubscriptionRef.make<ConnectionStatus>("connecting");
                const transport = scriptedTransport(() => Effect.succeed([ok(null)]), undefined, {
                    current: SubscriptionRef.get(status),
                    changes: SubscriptionRef.changes(status),
                });
                const transactions: Capability.TransactionsShape = {
                    capability: "transactions",
                    connection: transport.shape.connection,
                    begin,
                    commit: () => Effect.void,
                    cancel: () => Effect.void,
                };
                const withTransaction = withTransactionOn(
                    {
                        transport: transport.shape,
                        session: sealedSession("s-1"),
                        admit: Effect.void,
                        requestTimeout: "1 second",
                    },
                    handleOf,
                );
                return yield* Effect.provide(
                    Effect.gen(function* () {
                        const fiber = yield* Effect.forkScoped(
                            withTransaction(() => Effect.succeed("done")),
                            { startImmediately: true },
                        );
                        yield* TestClock.adjust("600 millis");
                        yield* SubscriptionRef.set(status, "connected");
                        return yield* Fiber.join(fiber);
                    }),
                    Layer.mergeAll(
                        Layer.succeed(Capability.Transactions, transactions),
                        TestClock.layer(),
                    ),
                );
            }),
        );
        expect(exit).toStrictEqual(Exit.succeed("done"));
        // Before the fix: the whole second again.
        const millis = given.map((timeout) =>
            timeout === undefined
                ? undefined
                : Option.getOrUndefined(Option.map(Duration.fromInput(timeout), Duration.toMillis)),
        );
        expect(millis).toStrictEqual([400]);
    });
});

/**
 * Review finding F06: a `begin`, a registration of a live query and its restart cannot be
 * interrupted half-way (decision 21), and they wait for a connection first. That wait is
 * interruptible, so with no connection and no request timeout a caller's timeout and an
 * interruption still return, and nothing is sent. Only the span from written to answered is
 * uninterruptible: "begin is not interrupted half-way" and its kin, in
 * `transaction-interactive.test.ts` and `live.test.ts`, stay as they were.
 *
 * A connection that drops after the wait and before the call is written is the transport's to
 * report, as a call not sent; it is not tested here.
 */
import { describe, expect, test } from "bun:test";
import { Table } from "@surrealdb/sqon";
import {
    Deferred,
    Duration,
    Effect,
    Exit,
    Fiber,
    Layer,
    Scope,
    Stream,
    SubscriptionRef,
} from "effect";
import * as Capability from "../../../../sdk/src/Capability.ts";
import type { SurrealLiveClosedError } from "../../../../sdk/src/errors.ts";
import { liveOn } from "../../../../sdk/src/Live.ts";
import { handleOf } from "../../../../sdk/src/parts.ts";
import { withTransactionOn } from "../../../../sdk/src/Transaction.ts";
import type {
    ConnectionStatus,
    LiveNotification,
} from "../../../../sdk/src/transport/Transport.ts";
import { closed, created, isLive, uuids } from "./live-fakes.ts";
import {
    ok,
    scriptedLive,
    scriptedTransactions,
    scriptedTransport,
    sealedSession,
} from "./tx-live-fakes.ts";

/**
 * A client whose connection is in `status`, never ready unless the test sets it: a `begin` and
 * a `LIVE SELECT` that were written would wait forever, as on a socket that never opens.
 */
const withStatus = (
    initial: ConnectionStatus,
    streams: ReadonlyArray<Stream.Stream<LiveNotification, SurrealLiveClosedError>> = [],
    begin: "never" | "answered" = "never",
) =>
    Effect.gen(function* () {
        const status = yield* SubscriptionRef.make(initial);
        const transport = scriptedTransport(
            (call) =>
                Effect.succeed([
                    ok(isLive(call) ? uuids[transport.calls.filter(isLive).length - 1] : null),
                ]),
            undefined,
            { current: SubscriptionRef.get(status), changes: SubscriptionRef.changes(status) },
        );
        const transactions = scriptedTransactions(
            transport.shape.connection,
            begin === "never" ? { begin: () => Effect.never } : {},
        );
        let subscriptions = 0;
        const live = scriptedLive(transport.shape.connection, () => {
            subscriptions += 1;
            return streams[subscriptions - 1] ?? Stream.never;
        });
        const route = {
            transport: transport.shape,
            session: sealedSession("s-1"),
            admit: Effect.void,
        };
        const capabilities = Layer.mergeAll(
            Layer.succeed(Capability.Transactions, transactions.shape),
            Layer.succeed(Capability.Live, live.shape),
        );
        return {
            status,
            transport,
            transactions,
            live,
            withTransaction: withTransactionOn(route, handleOf),
            operations: liveOn(route),
            capabilities,
        };
    });

/** `"timed out"` when `effect` did not end within `limit`, `"ended"` when it did. */
const timedOut = <A, E, R>(effect: Effect.Effect<A, E, R>, limit: Duration.Duration) =>
    Effect.timeoutOrElse(Effect.as(effect, "ended" as const), {
        duration: limit,
        orElse: () => Effect.succeed("timed out" as const),
    });

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
    Effect.runPromise(Effect.exit(Effect.scoped(effect)));

describe("F06: the wait for a connection can be interrupted, and sends nothing", () => {
    for (const status of ["connecting", "reconnecting"] as const) {
        test(`withTransaction under a caller's timeout returns, while ${status}`, async () => {
            const exit = await run(
                Effect.gen(function* () {
                    const client = yield* withStatus(status);
                    const answer = yield* timedOut(
                        Effect.provide(
                            client.withTransaction((tx) => tx.query("RETURN 1")),
                            client.capabilities,
                        ),
                        Duration.millis(20),
                    );
                    return { answer, steps: client.transactions.steps.length };
                }),
            );
            expect(exit).toStrictEqual(Exit.succeed({ answer: "timed out", steps: 0 }));
        });

        test(`live under a caller's timeout returns, while ${status}`, async () => {
            const exit = await run(
                Effect.gen(function* () {
                    const client = yield* withStatus(status);
                    const answer = yield* timedOut(
                        Effect.provide(
                            Effect.asVoid(client.operations.live(new Table("person"))),
                            client.capabilities,
                        ),
                        Duration.millis(20),
                    );
                    return { answer, sent: client.transport.calls.length };
                }),
            );
            expect(exit).toStrictEqual(Exit.succeed({ answer: "timed out", sent: 0 }));
        });
    }

    test("an interruption of withTransaction returns, and begins nothing", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const client = yield* withStatus("connecting");
                const fiber = yield* Effect.forkScoped(
                    Effect.provide(
                        client.withTransaction((tx) => tx.query("RETURN 1")),
                        client.capabilities,
                    ),
                    { startImmediately: true },
                );
                yield* Effect.yieldNow;
                yield* Fiber.interrupt(fiber);
                const ended = yield* Fiber.await(fiber);
                return { interrupted: Exit.hasInterrupts(ended), steps: client.transactions.steps };
            }),
        );
        expect(exit).toStrictEqual(Exit.succeed({ interrupted: true, steps: [] }));
    });

    test("an interruption of live returns, and registers nothing", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const client = yield* withStatus("connecting");
                const fiber = yield* Effect.forkScoped(
                    Effect.provide(
                        Effect.scoped(client.operations.live(new Table("person"))),
                        client.capabilities,
                    ),
                    { startImmediately: true },
                );
                yield* Effect.yieldNow;
                yield* Fiber.interrupt(fiber);
                const ended = yield* Fiber.await(fiber);
                return { interrupted: Exit.hasInterrupts(ended), sent: client.transport.calls };
            }),
        );
        expect(exit).toStrictEqual(Exit.succeed({ interrupted: true, sent: [] }));
    });

    test("once the connection is ready, the wait ends and begin is sent", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const client = yield* withStatus("connecting", [], "answered");
                yield* Effect.forkScoped(
                    Effect.provide(
                        client.withTransaction((tx) => tx.query("RETURN 1")),
                        client.capabilities,
                    ),
                    { startImmediately: true },
                );
                yield* Effect.yieldNow;
                const before = client.transactions.steps.length;
                yield* SubscriptionRef.set(client.status, "connected");
                yield* Effect.yieldNow;
                return { before, after: client.transactions.steps.map((step) => step.kind) };
            }),
        );
        expect(exit).toStrictEqual(Exit.succeed({ before: 0, after: ["begin", "commit"] }));
    });

    test("a restart that waits for a connection is ended by closing the scope, and registers nothing more", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const drop = yield* Deferred.make<void>();
                const client = yield* withStatus("connected", [
                    Stream.concat(
                        Stream.make(created(1)),
                        Stream.unwrap(
                            Effect.as(Deferred.await(drop), Stream.fail(closed("disconnected"))),
                        ),
                    ),
                ]);
                const scope = yield* Scope.make();
                yield* Effect.provide(
                    client.operations.live(new Table("person"), { restart: true }),
                    Layer.merge(client.capabilities, Layer.succeed(Scope.Scope, scope)),
                );
                // The connection is lost, and no new one comes.
                yield* SubscriptionRef.set(client.status, "reconnecting");
                yield* Deferred.succeed(drop, undefined);
                yield* Effect.yieldNow;
                const closing = yield* timedOut(Scope.close(scope, Exit.void), Duration.seconds(1));
                return {
                    closed: closing === "ended",
                    registrations: client.transport.calls.filter(isLive).length,
                };
            }),
        );
        expect(exit).toStrictEqual(Exit.succeed({ closed: true, registrations: 1 }));
    });
});

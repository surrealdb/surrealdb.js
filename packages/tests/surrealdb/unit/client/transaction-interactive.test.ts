/**
 * Run-time tests of `withTransaction` (decisions 12, 21, 33 and 37). That a call on the handle
 * cannot be the body's answer, and the exact error union and requirements, are proved by types in
 * `typecheck/client/transaction.ts` and `v3/target`. These tests cover what a type cannot: the
 * order of begin, commit and cancel; that begin and commit are not interrupted half-way; that an
 * unacknowledged commit is an unknown outcome; that a cleanup is tried once, within a limit; and
 * the revocation of the handle (`transaction-revoked`), by each route that `v3/TYPES.md` names:
 * a captured context, an outer finalizer, a pulled stream, a forked fiber and a region met by
 * hand. Each of those checks the error and that nothing was sent.
 */
import { describe, expect, test } from "bun:test";
import {
    Cause,
    Context,
    Deferred,
    Effect,
    Exit,
    Fiber,
    Layer,
    Schedule,
    type Scope,
    Stream,
} from "effect";
import * as TestClock from "effect/testing/TestClock";
import * as Capability from "../../../../sdk/src/Capability.ts";
import {
    isTransactionConflict,
    SurrealCallTerminatedError,
    SurrealConnectionUnavailableError,
    SurrealHttpError,
    SurrealNotFoundError,
    SurrealProtocolError,
    SurrealQueryError,
    SurrealTimeoutError,
    SurrealTransactionOutcomeUnknownError,
    SurrealUsageError,
} from "../../../../sdk/src/errors.ts";
import { handleOf } from "../../../../sdk/src/parts.ts";
import { queryable } from "../../../../sdk/src/Query.ts";
import { err, statement, statementTarget, ok as worked } from "../../../../sdk/src/Statement.ts";
import {
    inTransactionScope,
    isTransactionHandle,
    type Transaction,
    type TransactionHandle,
    withTransactionOn,
} from "../../../../sdk/src/Transaction.ts";
import { connection } from "../../../../sdk/src/transport/Transport.ts";
import {
    capturedLogs,
    failed,
    failureOf,
    ok,
    scriptedStreaming,
    scriptedTransactions,
    scriptedTransport,
    sealedSession,
    sealedTransaction,
    successOf,
    type TransactionScript,
} from "./tx-live-fakes.ts";

/** A client's transport, its transactions and streaming, and the session they run in. */
const setup = (script: TransactionScript = {}, rows: ReadonlyArray<unknown> = [1, 2, 3]) => {
    const transport = scriptedTransport(() => Effect.succeed([ok("answer")]));
    const transactions = scriptedTransactions(transport.shape.connection, script);
    const streaming = scriptedStreaming(transport.shape.connection, rows);
    const session = sealedSession("s-1");
    const withTransaction = withTransactionOn(
        { transport: transport.shape, session, admit: Effect.void },
        handleOf,
    );
    const capabilities = Layer.mergeAll(
        Layer.succeed(Capability.Transactions, transactions.shape),
        Layer.succeed(Capability.Streaming, streaming.shape),
    );
    const run = <A, E>(
        effect: Effect.Effect<A, E, Capability.Transactions | Capability.Streaming | Scope.Scope>,
    ) => Effect.runPromise(Effect.exit(Effect.scoped(Effect.provide(effect, capabilities))));
    return { transport, transactions, streaming, session, withTransaction, capabilities, run };
};

const kinds = (steps: ReadonlyArray<{ readonly kind: string }>) => steps.map((step) => step.kind);

describe("decision 12: withTransaction commits on success and cancels otherwise", () => {
    test("begin, the body's calls in the transaction and on the session, then commit", async () => {
        const { transport, transactions, session, withTransaction, run } = setup();
        const exit = await run(withTransaction((tx) => tx.query("RETURN 1")));
        expect(successOf(exit)).toStrictEqual(["answer"]);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "commit"]);
        expect(transactions.steps[0]).toStrictEqual({ kind: "begin", session });
        expect(transport.calls).toHaveLength(1);
        expect(transport.calls[0]?.transaction).toBe(sealedTransaction("tx-1"));
        expect(transactions.steps[1]).toStrictEqual({
            kind: "commit",
            transaction: sealedTransaction("tx-1"),
        });
        expect(transport.calls[0]?.session).toBe(session);
    });

    test("only the original Effect transaction handle is recognized, including a retrying handle", async () => {
        const { withTransaction, run, transport } = setup();
        const session = queryable<never>({
            transport: transport.shape,
            session: undefined,
            transaction: undefined,
            admit: Effect.void,
        });
        let reads = 0;
        const lookalike = {
            get execute() {
                reads++;
                return session.execute;
            },
        };
        for (const value of [null, undefined, session, lookalike])
            expect(isTransactionHandle(value)).toBe(false);
        expect(reads).toBe(0);
        for (const options of [{}, { retryConflicts: Schedule.recurs(1) }]) {
            let saved: unknown;
            const answer = await run(
                withTransaction(
                    (tx) =>
                        Effect.sync(() => {
                            saved = tx;
                            return [
                                isTransactionHandle(tx),
                                isTransactionHandle({ ...tx }),
                                isTransactionHandle({ execute: tx.execute }),
                            ];
                        }),
                    options,
                ),
            );
            expect(successOf(answer)).toEqual([true, false, false]);
            expect(isTransactionHandle(saved)).toBe(true);
        }
        expect(transport.calls).toHaveLength(0);
    });

    test("an SDK transaction scope is observable but cannot be supplied by an unrelated service", async () => {
        const { withTransaction, run } = setup();
        expect(await Effect.runPromise(inTransactionScope)).toBe(false);
        const unrelated = Context.Service<never, readonly object[]>("surrealdb/Transaction");
        expect(
            await Effect.runPromise(Effect.provideService(unrelated)([{}])(inTransactionScope)),
        ).toBe(false);
        const answer = await run(
            withTransaction(() =>
                Effect.all([
                    inTransactionScope,
                    withTransaction(() => inTransactionScope),
                    inTransactionScope,
                ]),
            ),
        );
        expect(successOf(answer)).toEqual([true, true, true]);
        expect(await Effect.runPromise(inTransactionScope)).toBe(false);
    });

    test("statement hooks observe the executing route, including a session nested in a transaction", async () => {
        const { transport, withTransaction, run } = setup();
        const session = queryable<never>({
            transport: transport.shape,
            session: undefined,
            transaction: undefined,
            admit: Effect.void,
        });
        const hooks = statement({
            text: "RETURN 1",
            bind: () => Effect.map(statementTarget, (target) => ({ target })),
            decode: () => statementTarget,
            classify: false,
        });
        const nested = statement({
            text: "RETURN 1",
            bind: () => worked({}),
            decode: () =>
                Effect.gen(function* () {
                    const before = yield* statementTarget;
                    const other = yield* session.execute(hooks);
                    return [before, other, yield* statementTarget];
                }),
            classify: false,
        });
        const exit = await run(
            withTransaction((tx) =>
                Effect.gen(function* () {
                    const outside = yield* statementTarget;
                    const inside = yield* tx.execute(hooks);
                    const result = yield* tx.execute(nested);
                    return { outside, inside, result, after: yield* statementTarget };
                }),
            ),
        );
        expect(successOf(exit)).toEqual({
            outside: "unknown",
            inside: "transaction",
            result: ["transaction", "session", "transaction"],
            after: "unknown",
        });
        expect(transport.calls.map((c) => c.params[1])).toEqual([
            { target: "transaction" },
            {},
            { target: "session" },
        ]);
        expect(await Effect.runPromise(statementTarget)).toBe("unknown");
    });

    test("a body that fails is cancelled, not committed, and its failure is the answer", async () => {
        const { transactions, withTransaction, run } = setup();
        const failure = new SurrealConnectionUnavailableError({ reason: "closed" });
        const exit = await run(withTransaction(() => Effect.fail(failure)));
        expect(failureOf(exit)).toStrictEqual(failure);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel"]);
    });

    test("a body that throws before it gives its Effect is cancelled, and the thrown value is the defect", async () => {
        // Review finding F07: the throw left the transaction open, with no cancel.
        const thrown = new TypeError("not an Effect");
        let kept: Effect.Effect<unknown, unknown> | undefined;
        // The region is met by hand, so the call can be kept past the body's end.
        const keep = <Region>(tx: TransactionHandle<Region>) => {
            const Unrelated = Context.Service<Transaction<Region>, void>("unrelated");
            kept = Effect.provideService(Unrelated)(undefined)(tx.query("RETURN 1"));
        };
        const { transport, transactions, withTransaction, run } = setup();
        const exit = await run(
            withTransaction((tx) => {
                keep(tx);
                throw thrown;
            }),
        );
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel"]);
        expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
        expect(
            Exit.isFailure(exit) &&
                exit.cause.reasons.some(
                    (reason) => Cause.isDieReason(reason) && reason.defect === thrown,
                ),
        ).toBe(true);
        // The lease ended with the body: a call it kept fails, and is not sent.
        const later = await Effect.runPromise(Effect.exit(kept ?? Effect.void));
        expect(failureOf(later)).toStrictEqual(
            new SurrealUsageError({ reason: "transaction-ended" }),
        );
        expect(transport.calls).toHaveLength(0);
    });

    test("a body that is interrupted is cancelled, and the interruption is the answer", async () => {
        const { transactions, withTransaction, capabilities } = setup();
        const exit = await Effect.runPromise(
            Effect.gen(function* () {
                const started = yield* Deferred.make<void>();
                const fiber = yield* Effect.forkChild(
                    withTransaction(() =>
                        Effect.andThen(Deferred.succeed(started, undefined), Effect.never),
                    ),
                );
                yield* Deferred.await(started);
                yield* Fiber.interrupt(fiber);
                return yield* Fiber.await(fiber);
            }).pipe(Effect.provide(capabilities)),
        );
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel"]);
    });

    // 2.x `unit/abort/query.test.ts`, "beginning a transaction is not done for a signal which has
    // aborted": a caller interrupted while it waits to be admitted begins nothing.
    test("interrupted while it waits to be admitted, nothing is begun and the body does not run", async () => {
        let bodyRan = false;
        const { transport, transactions, capabilities } = setup();
        const waiting = Effect.runSync(Deferred.make<void>());
        const withTransaction = withTransactionOn(
            {
                transport: transport.shape,
                session: sealedSession("s-1"),
                admit: Effect.andThen(Deferred.succeed(waiting, undefined), Effect.never),
            },
            handleOf,
        );
        const exit = await Effect.runPromise(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(
                    withTransaction(() =>
                        Effect.sync(() => {
                            bodyRan = true;
                        }),
                    ),
                );
                yield* Deferred.await(waiting);
                yield* Fiber.interrupt(fiber);
                return yield* Fiber.await(fiber);
            }).pipe(Effect.provide(capabilities)),
        );
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(bodyRan).toBe(false);
        expect(transactions.steps).toStrictEqual([]);
        expect(transport.calls).toHaveLength(0);
    }, 2_000);

    test("begin is not interrupted half-way: a caller interrupted meanwhile has the transaction cancelled when it begins", async () => {
        const gate = Effect.runSync(Deferred.make<void>());
        let bodyRan = false;
        const { transactions, withTransaction, capabilities } = setup({
            begin: () => Effect.as(Deferred.await(gate), sealedTransaction("tx-late")),
        });
        const exit = await Effect.runPromise(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(
                    withTransaction(() =>
                        Effect.sync(() => {
                            bodyRan = true;
                        }),
                    ),
                );
                yield* Effect.yieldNow;
                // The interruption waits for begin's answer, which comes after it was asked for.
                const interrupted = yield* Effect.forkChild(Fiber.interrupt(fiber));
                yield* Effect.yieldNow;
                expect(kinds(transactions.steps)).toStrictEqual(["begin"]);
                yield* Deferred.succeed(gate, undefined);
                yield* Fiber.join(interrupted);
                return yield* Fiber.await(fiber);
            }).pipe(Effect.provide(capabilities)),
        );
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(bodyRan).toBe(false);
        expect(transactions.steps).toStrictEqual([
            { kind: "begin", session: sealedSession("s-1") },
            { kind: "cancel", transaction: sealedTransaction("tx-late") },
        ]);
    });

    test("commit is not interrupted half-way: its answer is waited for", async () => {
        const gate = Effect.runSync(Deferred.make<void>());
        const { transactions, withTransaction, capabilities } = setup({
            commit: () => Deferred.await(gate),
        });
        const exit = await Effect.runPromise(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(
                    withTransaction(() => Effect.succeed("done")),
                );
                while (!kinds(transactions.steps).includes("commit")) yield* Effect.yieldNow;
                const interrupted = yield* Effect.forkChild(Fiber.interrupt(fiber));
                yield* Effect.yieldNow;
                yield* Deferred.succeed(gate, undefined);
                yield* Fiber.join(interrupted);
                return yield* Fiber.await(fiber);
            }).pipe(Effect.provide(capabilities)),
        );
        // The commit ran to its end and nothing was cancelled after it.
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "commit"]);
        expect(Exit.hasInterrupts(exit) || Exit.isSuccess(exit)).toBe(true);
    });

    test("a begin that fails has nothing to cancel", async () => {
        const failure = new SurrealConnectionUnavailableError({ reason: "closed" });
        const { transactions, withTransaction, run } = setup({ begin: () => Effect.fail(failure) });
        expect(failureOf(await run(withTransaction(() => Effect.succeed(1))))).toStrictEqual(
            failure,
        );
        expect(kinds(transactions.steps)).toStrictEqual(["begin"]);
    });
});

describe("decision 21: a commit not acknowledged is an unknown outcome, and cleanup is tried once", () => {
    test("a commit whose connection ended under it fails with SurrealTransactionOutcomeUnknownError", async () => {
        const cause = new SurrealCallTerminatedError({ method: "commit", reason: "disconnected" });
        const { transactions, withTransaction, run } = setup({ commit: () => Effect.fail(cause) });
        const exit = await run(withTransaction(() => Effect.succeed(1)));
        expect(failureOf(exit)).toStrictEqual(new SurrealTransactionOutcomeUnknownError({ cause }));
        // Nothing is sent after it: not a cancel, which could undo a commit that was applied.
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "commit"]);
    });

    test("a commit that timed out after it was sent fails with SurrealTransactionOutcomeUnknownError", async () => {
        const cause = new SurrealTimeoutError({ sent: true });
        const { withTransaction, run } = setup({ commit: () => Effect.fail(cause) });
        const exit = await run(withTransaction(() => Effect.succeed(1)));
        expect(failureOf(exit)).toStrictEqual(new SurrealTransactionOutcomeUnknownError({ cause }));
    });

    // F16: classified by delivery. A reply that could not be read, a garbled frame or an HTTP
    // response that is no answer, came after the commit was written.
    test("a commit whose reply was garbled fails with SurrealTransactionOutcomeUnknownError, and nothing is sent after it", async () => {
        const cause = new SurrealProtocolError({ reason: "unreadable-frame", cause: "garbled" });
        const { transactions, withTransaction, run } = setup({ commit: () => Effect.fail(cause) });
        const exit = await run(withTransaction(() => Effect.succeed(1)));
        expect(failureOf(exit)).toStrictEqual(new SurrealTransactionOutcomeUnknownError({ cause }));
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "commit"]);
    });

    test("a commit whose HTTP reply was no answer fails with SurrealTransactionOutcomeUnknownError", async () => {
        const cause = new SurrealHttpError({ status: 502, body: "bad gateway" });
        const { transactions, withTransaction, run } = setup({ commit: () => Effect.fail(cause) });
        const exit = await run(withTransaction(() => Effect.succeed(1)));
        expect(failureOf(exit)).toStrictEqual(new SurrealTransactionOutcomeUnknownError({ cause }));
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "commit"]);
    });

    test("a commit that was never sent is its own failure, and the transaction is cancelled", async () => {
        const cause = new SurrealTimeoutError({ sent: false });
        const { transactions, withTransaction, run } = setup({ commit: () => Effect.fail(cause) });
        expect(failureOf(await run(withTransaction(() => Effect.succeed(1))))).toStrictEqual(cause);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "commit", "cancel"]);
    });

    test("a cancel that fails is logged and tried once, and the body's failure stands", async () => {
        const logs = capturedLogs();
        const failure = new SurrealNotFoundError({
            code: 0,
            message: "missing",
            details: undefined,
            statement: undefined,
        });
        const { transactions, withTransaction, run } = setup({
            cancel: () =>
                Effect.fail(new SurrealCallTerminatedError({ method: "cancel", reason: "closed" })),
        });
        const exit = await run(
            Effect.provide(
                withTransaction(() => Effect.fail(failure)),
                logs.layer,
            ),
        );
        expect(failureOf(exit)).toStrictEqual(failure);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel"]);
        expect(logs.lines).toHaveLength(1);
        expect(logs.lines[0]?.level).toBe("Warn");
        expect(String(logs.lines[0]?.message)).toContain("cancel failed, and is not tried again");
        expect(logs.lines[0]?.cause).toContain("SurrealCallTerminatedError");
    });

    test("a cancel that does not answer is given up after its limit, under a test clock", async () => {
        const logs = capturedLogs();
        const { transactions, withTransaction, capabilities } = setup({
            cancel: () => Effect.never,
        });
        const failure = new SurrealConnectionUnavailableError({ reason: "closed" });
        const exit = await Effect.runPromise(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(withTransaction(() => Effect.fail(failure)));
                while (!kinds(transactions.steps).includes("cancel")) yield* Effect.yieldNow;
                yield* TestClock.adjust("4999 millis");
                expect(fiber.pollUnsafe()).toBeUndefined();
                yield* TestClock.adjust("1 millis");
                return yield* Fiber.await(fiber);
            }).pipe(Effect.provide(Layer.mergeAll(capabilities, TestClock.layer(), logs.layer))),
        );
        expect(failureOf(exit)).toStrictEqual(failure);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel"]);
        expect(logs.lines.map((line) => String(line.message))).toStrictEqual([
            "surrealdb: cancel timed out, and is not tried again",
        ]);
    });
});

describe("decision 37: withTransaction repeats a conflict only with retryConflicts, and runs it all again", () => {
    const conflict = new SurrealQueryError({
        code: -32000,
        message: "conflict",
        details: { kind: "TransactionConflict" },
        statement: undefined,
    });

    test("a conflict on commit begins, runs the body and commits again", async () => {
        let commits = 0;
        let bodies = 0;
        const { transactions, withTransaction, run } = setup({
            commit: () => {
                commits += 1;
                return commits === 1 ? Effect.fail(conflict) : Effect.void;
            },
        });
        const exit = await run(
            withTransaction(() => Effect.sync(() => ++bodies), {
                retryConflicts: Schedule.recurs(2),
            }),
        );
        expect(successOf(exit)).toStrictEqual(2);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "commit", "begin", "commit"]);
    });

    /**
     * A client whose transport answers a query in the transaction with a conflict the first
     * `inTransaction` times, and a query on the session, outside it, always with a conflict.
     */
    const conflicted = (inTransaction: number) => {
        let answered = 0;
        const transport = scriptedTransport((call) => {
            if (call.transaction === undefined) {
                return Effect.succeed([failed("Query", "TransactionConflict")]);
            }
            answered += 1;
            return Effect.succeed(
                answered <= inTransaction
                    ? [failed("Query", "TransactionConflict")]
                    : [ok("answer")],
            );
        });
        const transactions = scriptedTransactions(transport.shape.connection);
        const route = {
            transport: transport.shape,
            session: sealedSession("s-1"),
            admit: Effect.void,
        };
        const withTransaction = withTransactionOn(route, handleOf);
        const session = queryable<never>({ ...route, transaction: undefined });
        const provide = <A, E>(
            effect: Effect.Effect<A, E, Capability.Transactions | Scope.Scope>,
        ) =>
            Effect.runPromise(
                Effect.exit(
                    Effect.scoped(
                        Effect.provide(
                            effect,
                            Layer.succeed(Capability.Transactions, transactions.shape),
                        ),
                    ),
                ),
            );
        return { transport, transactions, withTransaction, session, provide };
    };

    test("a failure carried from a previous attempt cannot authorize a second replay", async () => {
        const { transactions, transport, withTransaction, provide } = conflicted(1);
        let previous: unknown;
        const exit = await provide(
            withTransaction(
                (tx) =>
                    Effect.gen(function* () {
                        if (previous !== undefined) {
                            yield* tx.query("UPDATE accepted");
                            return yield* Effect.fail(previous);
                        }
                        return yield* Effect.catch(tx.query("UPDATE contested"), (error) => {
                            previous = error;
                            return Effect.fail(error);
                        });
                    }),
                { retryConflicts: Schedule.recurs(2) },
            ),
        );
        expect(failureOf(exit)).toBe(previous);
        expect(transport.calls).toHaveLength(2);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel", "begin", "cancel"]);
    });

    test("a conflict on a parallel call cannot authorize replay of a failed decoder", async () => {
        const started = Deferred.makeUnsafe<void>();
        const reply = Deferred.makeUnsafe<void>();
        const transport = scriptedTransport(() =>
            Effect.suspend(() => {
                if (transport.calls.length > 1)
                    return Effect.succeed([failed("Query", "TransactionConflict")]);
                return Effect.andThen(
                    Deferred.succeed(started, undefined),
                    Effect.as(Deferred.await(reply), [ok(1)]),
                );
            }),
        );
        const transactions = scriptedTransactions(transport.shape.connection);
        const run = withTransactionOn(
            { transport: transport.shape, session: sealedSession("s-1"), admit: Effect.void },
            handleOf,
        );
        const madeUp = statement({
            text: "RETURN 1",
            bind: () => worked({}),
            decode: () => err(conflict),
            classify: false,
        });
        const program = run(
            (tx) =>
                Effect.gen(function* () {
                    const pending = yield* Effect.forkChild(tx.execute(madeUp));
                    yield* Deferred.await(started);
                    yield* Effect.ignore(tx.query("UPDATE contested"));
                    yield* Deferred.succeed(reply, undefined);
                    return yield* Fiber.join(pending);
                }),
            { retryConflicts: Schedule.recurs(1) },
        );
        const exit = await Effect.runPromiseExit(
            Effect.provide(program, Layer.succeed(Capability.Transactions, transactions.shape)),
        );
        expect(failureOf(exit)).toBe(conflict);
        expect(transport.calls).toHaveLength(2);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel"]);
    });

    test("a conflict of a call on the handle cancels, then runs it all again", async () => {
        const { transactions, withTransaction, provide } = conflicted(1);
        let bodies = 0;
        const exit = await provide(
            withTransaction(
                (tx) =>
                    Effect.andThen(
                        Effect.sync(() => ++bodies),
                        tx.query("UPDATE a"),
                    ),
                { retryConflicts: Schedule.recurs(2) },
            ),
        );
        expect(successOf(exit)).toStrictEqual(["answer"]);
        expect(bodies).toBe(2);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel", "begin", "commit"]);
    });

    for (const retries of [false, true]) {
        test(`the handle refuses every write with retries ${retries ? "on" : "off"} (decision 35)`, async () => {
            const { withTransaction, provide } = conflicted(0);
            const exit = await provide(
                withTransaction(
                    (tx) =>
                        Effect.sync(() => {
                            const before = tx.query;
                            return {
                                set: Reflect.set(tx, "query", undefined),
                                defined: Reflect.defineProperty(tx, "extra", { value: 1 }),
                                deleted: Reflect.deleteProperty(tx, "query"),
                                same: tx.query === before || typeof tx.query === "function",
                                extra: Reflect.has(tx, "extra"),
                            };
                        }),
                    retries ? { retryConflicts: Schedule.recurs(1) } : {},
                ),
            );
            expect(successOf(exit)).toStrictEqual({
                set: false,
                defined: false,
                deleted: false,
                same: true,
                extra: false,
            });
        });
    }
    test("observing a successful query reads its statement statistics only once", async () => {
        let reads = 0;
        const entry = {
            ...ok(1),
            get time() {
                reads++;
                return "1ms";
            },
        };
        const transport = scriptedTransport(() => Effect.succeed([entry, entry]));
        const transactions = scriptedTransactions(transport.shape.connection, {});
        const run = withTransactionOn(
            { transport: transport.shape, session: undefined, admit: Effect.void },
            handleOf,
        );
        const exit = await Effect.runPromiseExit(
            Effect.provide(
                run((tx) => tx.query("RETURN 1; RETURN 1"), { retryConflicts: Schedule.recurs(1) }),
                Layer.succeed(Capability.Transactions, transactions.shape),
            ),
        );
        expect(successOf(exit)).toStrictEqual([1, 1]);
        expect(reads).toBe(2);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "commit"]);
    });

    test("a conflict the body made itself is not repeated: it is not the transaction's", async () => {
        // Review finding F08: this ran twice under `Schedule.recurs(1)`.
        const { transactions, withTransaction, provide } = conflicted(0);
        let bodies = 0;
        const exit = await provide(
            withTransaction(
                () =>
                    Effect.suspend(() => {
                        bodies += 1;
                        return Effect.fail(conflict);
                    }),
                { retryConflicts: Schedule.recurs(2) },
            ),
        );
        expect(failureOf(exit)).toBe(conflict);
        expect(bodies).toBe(1);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel"]);
    });

    test("a conflict the caller's decoder made after the server answered success is not repeated", async () => {
        // A-R08: the hook's conflict came out of a call on the handle, and ran the body three times.
        const { transactions, withTransaction, provide } = conflicted(0);
        let bodies = 0;
        let decoded = 0;
        const madeUp = statement({
            text: "RETURN 1",
            bind: () => worked({}),
            decode: () => {
                decoded += 1;
                return err(conflict);
            },
            classify: false,
        });
        const exit = await provide(
            withTransaction(
                (tx) =>
                    Effect.andThen(
                        Effect.sync(() => ++bodies),
                        tx.execute(madeUp),
                    ),
                { retryConflicts: Schedule.recurs(2) },
            ),
        );
        expect(failureOf(exit)).toBe(conflict);
        expect({ bodies, decoded }).toStrictEqual({ bodies: 1, decoded: 1 });
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel"]);
    });

    test("a decoder's conflict, after the body caught one the server reported, is not repeated", async () => {
        // The server reported a conflict in this attempt, but not for the call that failed: the
        // conflict the body fails with is the decoder's, made after the server answered success.
        const { transactions, withTransaction, provide } = conflicted(1);
        let bodies = 0;
        const madeUp = statement({
            text: "RETURN 1",
            bind: () => worked({}),
            decode: () => err(conflict),
            classify: false,
        });
        const exit = await provide(
            withTransaction(
                (tx) =>
                    Effect.gen(function* () {
                        bodies += 1;
                        yield* Effect.ignore(tx.query("UPDATE a"));
                        return yield* tx.execute(madeUp);
                    }),
                { retryConflicts: Schedule.recurs(2) },
            ),
        );
        expect(failureOf(exit)).toBe(conflict);
        expect(bodies).toBe(1);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel"]);
    });

    test("a conflict the server reported in a statement of execute's answer is still repeated", async () => {
        const { transactions, withTransaction, provide } = conflicted(1);
        let bodies = 0;
        const plain = statement({
            text: "UPDATE a",
            bind: () => worked({}),
            decode: (results) => worked(results[0]),
            classify: false,
        });
        const exit = await provide(
            withTransaction(
                (tx) =>
                    Effect.andThen(
                        Effect.sync(() => ++bodies),
                        tx.execute(plain),
                    ),
                { retryConflicts: Schedule.recurs(2) },
            ),
        );
        expect(successOf(exit)).toBe("answer");
        expect(bodies).toBe(2);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel", "begin", "commit"]);
    });

    /** What a library's statement makes of a server failure: an error of its own, the failure inside. */
    class Refused {
        readonly _tag = "Refused";
        constructor(readonly cause: unknown) {}
    }

    /** A statement whose `classify` gives every server failure the library's own error. */
    const classified = statement({
        text: "UPDATE a",
        bind: () => worked({}),
        decode: (results) => worked(results[0]),
        classify: (failure) => new Refused(failure),
    });

    test("an API query conflict retries the whole transaction through a derived API", async () => {
        let queries = 0;
        const transport = scriptedTransport(
            () =>
                Effect.succeed([
                    ++queries === 1
                        ? failed("Query", "TransactionConflict")
                        : ok({ status: 200, body: "done" }),
                ]),
            ["api", "transactions"],
        );
        const transactions = scriptedTransactions(transport.shape.connection);
        const run = withTransactionOn(
            { transport: transport.shape, session: undefined, admit: Effect.void },
            handleOf,
        );
        const exit = await Effect.runPromiseExit(
            Effect.provide(
                run(
                    (tx) =>
                        tx
                            .api()
                            .header("x-test", "value")
                            .header("other", null)
                            .get("/probe", { value: true }),
                    { retryConflicts: Schedule.recurs(1) },
                ),
                Layer.succeed(Capability.Transactions, transactions.shape),
            ),
        );
        expect(successOf(exit)).toBe("done");
        expect(transport.calls.map((call) => call.transaction)).toEqual([
            sealedTransaction("tx-1"),
            sealedTransaction("tx-2"),
        ]);
        expect(kinds(transactions.steps)).toEqual(["begin", "cancel", "begin", "commit"]);
    });

    test("gql repeats a server conflict in a statement envelope", async () => {
        const { transactions, transport, withTransaction, provide } = conflicted(1);
        const exit = await provide(
            withTransaction((tx) => tx.gql("SELECT * FROM a"), {
                retryConflicts: Schedule.recurs(1),
            }),
        );
        expect(successOf(exit)).toStrictEqual(["answer"]);
        expect(transport.calls.map((c) => c.method)).toStrictEqual(["gql", "gql"]);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel", "begin", "commit"]);
    });

    test("the schedule sees the server report even if classify returns a different conflict", async () => {
        const { transactions, withTransaction, provide } = conflicted(2);
        const inputs: unknown[] = [];
        const mapped = statement({
            text: "UPDATE a",
            bind: () => worked({}),
            decode: (results) => worked(results[0]),
            classify: () => conflict,
        });
        const exit = await provide(
            withTransaction((tx) => tx.execute(mapped), {
                retryConflicts: Schedule.recurs(1).pipe(
                    Schedule.while(({ input }: Schedule.Metadata<number, unknown>) => {
                        inputs.push(input);
                        return true;
                    }),
                ),
            }),
        );
        expect(failureOf(exit)).toBe(conflict);
        expect(inputs).toHaveLength(1);
        expect(inputs[0]).toMatchObject({
            message: "failed",
            details: { kind: "TransactionConflict" },
        });
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel", "begin", "cancel"]);
    });

    for (const kind of ["decoder", "classifier"])
        for (const first of ["conflict", "other"]) {
            test(`a shared failure from another ${kind} blocks replay with ${first} finishing first`, async () => {
                const shared = new Refused("shared");
                const entered = Deferred.makeUnsafe<void>();
                const release = Deferred.makeUnsafe<void>();
                const transport = scriptedTransport((call) => {
                    const conflict = call.params[0] === "UPDATE a";
                    const response = conflict
                        ? failed("Query", "TransactionConflict")
                        : kind === "decoder"
                          ? ok(1)
                          : failed("NotFound", "Table");
                    if (conflict === (first === "conflict")) return Effect.succeed([response]);
                    return Effect.andThen(
                        Deferred.succeed(entered, undefined),
                        Effect.as(Deferred.await(release), [response]),
                    );
                });
                const transactions = scriptedTransactions(transport.shape.connection);
                const run = withTransactionOn(
                    {
                        transport: transport.shape,
                        session: sealedSession("s-1"),
                        admit: Effect.void,
                    },
                    handleOf,
                );
                const request = (text: string) =>
                    statement({
                        text,
                        bind: () => worked({}),
                        decode: () => err(shared),
                        classify: () => shared,
                    });
                const program = run(
                    (tx) =>
                        Effect.gen(function* () {
                            const conflict = tx.execute(request("UPDATE a"));
                            const other = tx.execute(request("RETURN 1"));
                            const late = yield* Effect.forkChild(
                                first === "conflict" ? other : conflict,
                            );
                            yield* Deferred.await(entered);
                            const early = yield* Effect.exit(
                                first === "conflict" ? conflict : other,
                            );
                            yield* Deferred.succeed(release, undefined);
                            const last = yield* Fiber.await(late);
                            return yield* first === "conflict" ? last : early;
                        }),
                    { retryConflicts: Schedule.recurs(1) },
                );
                const exit = await Effect.runPromiseExit(
                    Effect.provide(
                        program,
                        Layer.succeed(Capability.Transactions, transactions.shape),
                    ),
                );
                expect(failureOf(exit)).toBe(shared);
                expect(transport.calls).toHaveLength(2);
                expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel"]);
            });
        }

    test("a conflict that a statement's classify gave another error is still repeated", async () => {
        const { transactions, withTransaction, provide } = conflicted(1);
        let bodies = 0;
        const exit = await provide(
            withTransaction(
                (tx) =>
                    Effect.andThen(
                        Effect.sync(() => ++bodies),
                        tx.execute(classified),
                    ),
                { retryConflicts: Schedule.recurs(2) },
            ),
        );
        expect(successOf(exit)).toBe("answer");
        expect(bodies).toBe(2);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel", "begin", "commit"]);
    });

    test("when the schedule gives up, the failure is what classify gave, the last attempt's", async () => {
        const { transactions, withTransaction, provide } = conflicted(5);
        const given: Array<unknown> = [];
        const exit = await provide(
            withTransaction(
                (tx) =>
                    Effect.tapError(tx.execute(classified), (error) =>
                        Effect.sync(() => given.push(error)),
                    ),
                { retryConflicts: Schedule.recurs(2) },
            ),
        );
        const failure: unknown = failureOf(exit);
        expect(failure).toBeInstanceOf(Refused);
        expect(isTransactionConflict(failure)).toBe(false);
        expect(given).toHaveLength(3);
        expect(failure).toBe(given[2]);
        expect(
            given.map((error) => error instanceof Refused && isTransactionConflict(error.cause)),
        ).toStrictEqual([true, true, true]);
        expect(kinds(transactions.steps)).toStrictEqual([
            "begin",
            "cancel",
            "begin",
            "cancel",
            "begin",
            "cancel",
        ]);
    });

    test("the schedule is given the server's conflict, not what classify gave", async () => {
        const { withTransaction, provide } = conflicted(1);
        const inputs: Array<unknown> = [];
        const exit = await provide(
            withTransaction((tx) => tx.execute(classified), {
                retryConflicts: Schedule.recurs(2).pipe(
                    Schedule.while(({ input }: Schedule.Metadata<number, unknown>) => {
                        inputs.push(input);
                        return true;
                    }),
                ),
            }),
        );
        expect(successOf(exit)).toBe("answer");
        expect(inputs.map(isTransactionConflict)).toStrictEqual([true]);
    });

    test("what classify gave for a failure that is no conflict is not repeated", async () => {
        const transport = scriptedTransport(() =>
            Effect.succeed([failed("NotFound", "Table", "no table")]),
        );
        const transactions = scriptedTransactions(transport.shape.connection);
        const withTransaction = withTransactionOn(
            { transport: transport.shape, session: sealedSession("s-1"), admit: Effect.void },
            handleOf,
        );
        let bodies = 0;
        const exit = await Effect.runPromise(
            Effect.exit(
                Effect.provide(
                    withTransaction(
                        (tx) =>
                            Effect.andThen(
                                Effect.sync(() => ++bodies),
                                tx.execute(classified),
                            ),
                        { retryConflicts: Schedule.recurs(2) },
                    ),
                    Layer.succeed(Capability.Transactions, transactions.shape),
                ),
            ),
        );
        expect(failureOf(exit)).toBeInstanceOf(Refused);
        expect(bodies).toBe(1);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel"]);
    });

    test("the same error made by the body, after it caught a conflict the server reported, is not repeated", async () => {
        // The server reported a conflict in this attempt, but not behind the failure the body
        // ends with: that one the body made, and no call on the handle failed with it.
        const { transactions, withTransaction, provide } = conflicted(1);
        let bodies = 0;
        const exit = await provide(
            withTransaction(
                (tx) =>
                    Effect.gen(function* () {
                        bodies += 1;
                        yield* Effect.ignore(tx.execute(classified));
                        return yield* Effect.fail(new Refused(conflict));
                    }),
                { retryConflicts: Schedule.recurs(2) },
            ),
        );
        expect(failureOf(exit)).toBeInstanceOf(Refused);
        expect(bodies).toBe(1);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel"]);
    });

    test("what classify gave for another failure, after the body caught a conflict the server reported, is not repeated", async () => {
        // The server reported a conflict in this attempt, but not for the call that failed: its
        // statement failed for a table that is not there, and the server reported no conflict
        // while it ran.
        let answered = 0;
        const transport = scriptedTransport(() => {
            answered += 1;
            return Effect.succeed([
                answered === 1
                    ? failed("Query", "TransactionConflict")
                    : failed("NotFound", "Table", "no table"),
            ]);
        });
        const transactions = scriptedTransactions(transport.shape.connection);
        const withTransaction = withTransactionOn(
            { transport: transport.shape, session: sealedSession("s-1"), admit: Effect.void },
            handleOf,
        );
        let bodies = 0;
        const exit = await Effect.runPromise(
            Effect.exit(
                Effect.provide(
                    withTransaction(
                        (tx) =>
                            Effect.gen(function* () {
                                bodies += 1;
                                yield* Effect.ignore(tx.query("UPDATE a"));
                                return yield* tx.execute(classified);
                            }),
                        { retryConflicts: Schedule.recurs(2) },
                    ),
                    Layer.succeed(Capability.Transactions, transactions.shape),
                ),
            ),
        );
        const failure = failureOf(exit);
        expect(failure).toBeInstanceOf(Refused);
        expect(failure instanceof Refused && isTransactionConflict(failure.cause)).toBe(false);
        expect(bodies).toBe(1);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel"]);
    });

    test("one error object for every failure is the transaction's only in the attempt a conflict was behind it", async () => {
        // A statement that fails every time with one shared object: the first attempt's failure
        // has the server's conflict behind it, and the second attempt's, which the body made
        // from the same object with no call, has none.
        const shared = new Refused("shared");
        const sharing = statement({
            text: "UPDATE a",
            bind: () => worked({}),
            decode: (results) => worked(results[0]),
            classify: () => shared,
        });
        const { transactions, withTransaction, provide } = conflicted(1);
        let bodies = 0;
        const exit = await provide(
            withTransaction(
                (tx) =>
                    Effect.suspend(() => {
                        bodies += 1;
                        return bodies === 1 ? tx.execute(sharing) : Effect.fail(shared);
                    }),
                { retryConflicts: Schedule.recurs(5) },
            ),
        );
        expect(failureOf(exit)).toBe(shared);
        expect(bodies).toBe(2);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel", "begin", "cancel"]);
    });

    test("without retryConflicts what classify gave is the failure, and nothing is run again", async () => {
        const { transactions, withTransaction, provide } = conflicted(1);
        let bodies = 0;
        const exit = await provide(
            withTransaction((tx) =>
                Effect.andThen(
                    Effect.sync(() => ++bodies),
                    tx.execute(classified),
                ),
            ),
        );
        expect(failureOf(exit)).toBeInstanceOf(Refused);
        expect(bodies).toBe(1);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel"]);
    });

    test("a conflict of a call on the session, inside the body, is not repeated", async () => {
        const { transactions, withTransaction, session, provide } = conflicted(0);
        let bodies = 0;
        const exit = await provide(
            withTransaction(
                () =>
                    Effect.andThen(
                        Effect.sync(() => ++bodies),
                        session.query("UPDATE b"),
                    ),
                { retryConflicts: Schedule.recurs(2) },
            ),
        );
        expect(isTransactionConflict(failureOf(exit))).toBe(true);
        expect(bodies).toBe(1);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel"]);
    });

    test("a conflict of the handle's call, caught and failed again by the body, is still the transaction's", async () => {
        const { transactions, withTransaction, provide } = conflicted(1);
        const exit = await provide(
            withTransaction(
                (tx) =>
                    Effect.catch(tx.query("UPDATE a"), (error) =>
                        Effect.andThen(Effect.logDebug("seen"), Effect.fail(error)),
                    ),
                { retryConflicts: Schedule.recurs(2) },
            ),
        );
        expect(successOf(exit)).toStrictEqual(["answer"]);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel", "begin", "commit"]);
    });

    /** Streams of the scripted connection: the first `inTransaction` of the transaction's fail with a conflict, and every one of the session's does. */
    const conflictedStreams = (inTransaction: number) => {
        const base = conflicted(0);
        let failedInTransaction = 0;
        const streaming: Capability.StreamingShape = {
            capability: "streaming",
            connection: base.transport.shape.connection,
            stream: (call) =>
                Stream.suspend(() => {
                    if (call.transaction === undefined) return Stream.fail(conflict);
                    failedInTransaction += 1;
                    return failedInTransaction <= inTransaction
                        ? Stream.fail(conflict)
                        : Stream.make({ kind: "rows", statement: 0, batch: 0, rows: [1] });
                }),
        };
        const provide = <A, E>(
            effect: Effect.Effect<
                A,
                E,
                Capability.Transactions | Capability.Streaming | Scope.Scope
            >,
        ) => base.provide(Effect.provide(effect, Layer.succeed(Capability.Streaming, streaming)));
        return { ...base, provide };
    };

    test("a conflict raised in a stream of the handle cancels, then runs it all again", async () => {
        const { transactions, withTransaction, provide } = conflictedStreams(1);
        let bodies = 0;
        const exit = await provide(
            withTransaction(
                (tx) =>
                    Effect.andThen(
                        Effect.sync(() => ++bodies),
                        Stream.runCollect(tx.queryRows("SELECT 1")),
                    ),
                { retryConflicts: Schedule.recurs(2) },
            ),
        );
        expect(successOf(exit)).toStrictEqual([1]);
        expect(bodies).toBe(2);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel", "begin", "commit"]);
    });

    test("a conflict raised in a stream of the session, inside the body, is not repeated", async () => {
        const { transactions, withTransaction, session, provide } = conflictedStreams(0);
        let bodies = 0;
        const exit = await provide(
            withTransaction(
                () =>
                    Effect.andThen(
                        Effect.sync(() => ++bodies),
                        Stream.runCollect(session.queryRows("SELECT 1")),
                    ),
                { retryConflicts: Schedule.recurs(2) },
            ),
        );
        expect(failureOf(exit)).toBe(conflict);
        expect(bodies).toBe(1);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel"]);
    });

    test("without retryConflicts a conflict is the failure, and nothing is run again", async () => {
        const { transactions, withTransaction, run } = setup({
            commit: () => Effect.fail(conflict),
        });
        expect(failureOf(await run(withTransaction(() => Effect.succeed(1))))).toStrictEqual(
            conflict,
        );
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "commit"]);
    });

    test("an unknown outcome is never repeated, whatever the schedule", async () => {
        const cause = new SurrealCallTerminatedError({ method: "commit", reason: "disconnected" });
        const { transactions, withTransaction, run } = setup({ commit: () => Effect.fail(cause) });
        const exit = await run(
            withTransaction(() => Effect.succeed(1), { retryConflicts: Schedule.forever }),
        );
        expect(failureOf(exit)).toStrictEqual(new SurrealTransactionOutcomeUnknownError({ cause }));
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "commit"]);
    });
});

describe("decision 30: a capability of another connection is refused before anything is sent", () => {
    test("Capability.Transactions of another transport fails with other-connection, and nothing begins", async () => {
        const { transport, withTransaction } = setup();
        const foreign = scriptedTransactions(connection());
        const exit = await Effect.runPromise(
            Effect.exit(
                Effect.provide(
                    withTransaction(() => Effect.succeed(1)),
                    Layer.succeed(Capability.Transactions, foreign.shape),
                ),
            ),
        );
        expect(failureOf(exit)).toStrictEqual(
            new SurrealUsageError({ reason: "other-connection" }),
        );
        expect(foreign.steps).toHaveLength(0);
        expect(transport.calls).toHaveLength(0);
    });

    test("Capability.Streaming of another transport fails a stream with other-connection", async () => {
        const { transactions, withTransaction } = setup();
        const foreign = scriptedStreaming(connection(), [1]);
        const exit = await Effect.runPromise(
            Effect.exit(
                Effect.provide(
                    withTransaction((tx) => Stream.runCollect(tx.queryRows("SELECT 1"))),
                    Layer.mergeAll(
                        Layer.succeed(Capability.Transactions, transactions.shape),
                        Layer.succeed(Capability.Streaming, foreign.shape),
                    ),
                ),
            ),
        );
        expect(failureOf(exit)).toStrictEqual(
            new SurrealUsageError({ reason: "other-connection" }),
        );
        expect(foreign.calls).toHaveLength(0);
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "cancel"]);
    });
});

describe("decision 33: the handle is revoked when the body ends (transaction-revoked)", () => {
    const ended = new SurrealUsageError({ reason: "transaction-ended" });

    test("inside the body its calls and its streams run", async () => {
        const { streaming, withTransaction, run } = setup();
        const exit = await run(
            withTransaction((tx) => Stream.runCollect(tx.queryRows("SELECT 1"))),
        );
        expect(successOf(exit)).toStrictEqual([1, 2, 3]);
        expect(streaming.calls).toHaveLength(1);
    });

    test("a call with the body's context attached to it, run after the body ended, fails and sends nothing", async () => {
        const { transport, withTransaction, run } = setup();
        let leaked: Effect.Effect<unknown, unknown> | undefined;
        // The body's context is taken by a function that can name the region.
        const capture = <Region>(tx: TransactionHandle<Region>) =>
            Effect.map(Effect.context<Transaction<Region>>(), (context) => {
                leaked = Effect.provideContext(tx.query("RETURN 1"), context);
            });
        await run(withTransaction((tx) => capture(tx)));
        const sentBefore = transport.calls.length;
        expect(
            failureOf(await Effect.runPromise(Effect.exit(leaked ?? Effect.void))),
        ).toStrictEqual(ended);
        expect(transport.calls).toHaveLength(sentBefore);
    });

    test("an ended transaction refuses a statement before invoking its binding hook", async () => {
        const { transport, withTransaction, run } = setup();
        let bindings = 0;
        const action = statement({
            text: "RETURN 1",
            bind: () => {
                bindings++;
                return worked({});
            },
            decode: () => worked(1),
            classify: false,
        });
        let pending: Effect.Effect<unknown, unknown> | undefined;
        const prepare = <Region>(tx: TransactionHandle<Region>) =>
            Effect.map(Effect.context<Transaction<Region>>(), (context) => {
                pending = Effect.provideContext(tx.execute(action), context);
            });
        await run(withTransaction((tx) => prepare(tx)));
        expect(failureOf(await Effect.runPromiseExit(pending ?? Effect.void))).toEqual(ended);
        expect(bindings).toBe(0);
        expect(transport.calls).toHaveLength(0);
    });

    test("a call from a finalizer registered in an outer scope fails and sends nothing", async () => {
        const { transport, withTransaction, capabilities } = setup();
        let late: Exit.Exit<unknown, unknown> | undefined;
        await Effect.runPromise(
            Effect.scoped(
                withTransaction((tx) =>
                    Effect.addFinalizer(() =>
                        Effect.map(Effect.exit(tx.query("RETURN 1")), (exit) => {
                            late = exit;
                        }),
                    ),
                ),
            ).pipe(Effect.provide(capabilities)),
        );
        expect(late === undefined ? undefined : failureOf(late)).toStrictEqual(ended);
        expect(transport.calls).toHaveLength(0);
    });

    test("a stream of rows turned into a pull inside the body gives nothing after it", async () => {
        const { streaming, withTransaction, capabilities } = setup();
        const exit = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const pull = yield* withTransaction((tx) =>
                        Stream.toPull(tx.queryRows("SELECT 1")),
                    );
                    return yield* Effect.exit(pull);
                }),
            ).pipe(Effect.provide(capabilities)),
        );
        expect(failureOf(exit)).toStrictEqual(ended);
        expect(streaming.calls).toHaveLength(0);
    });

    test("a stream pulled inside the body and again after it gives no row after it", async () => {
        const { withTransaction, capabilities } = setup();
        const exits = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const [pull, first] = yield* withTransaction((tx) =>
                        Effect.gen(function* () {
                            const pull = yield* Stream.toPull(tx.queryRows("SELECT 1"));
                            return [pull, yield* Effect.exit(pull)] as const;
                        }),
                    );
                    return [first, yield* Effect.exit(pull)] as const;
                }),
            ).pipe(Effect.provide(capabilities)),
        );
        expect(Exit.isSuccess(exits[0])).toBe(true);
        expect(failureOf(exits[1])).toStrictEqual(ended);
    });

    test("a call from a fiber forked into an outer scope, run after the body ended, fails and sends nothing", async () => {
        const { transport, withTransaction, capabilities } = setup();
        const exit = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const outer = yield* Effect.scope;
                    const release = yield* Deferred.make<void>();
                    const fiber = yield* withTransaction((tx) =>
                        Effect.forkIn(
                            Effect.andThen(Deferred.await(release), tx.query("RETURN 1")),
                            outer,
                        ),
                    );
                    yield* Deferred.succeed(release, undefined);
                    return yield* Fiber.await(fiber);
                }),
            ).pipe(Effect.provide(capabilities)),
        );
        expect(failureOf(exit)).toStrictEqual(ended);
        expect(transport.calls).toHaveLength(0);
    });

    test("a forked fiber that calls while the body still runs is in the transaction", async () => {
        const { transport, withTransaction, run } = setup();
        const exit = await run(
            withTransaction((tx) =>
                Effect.flatMap(Effect.forkChild(tx.query("RETURN 1")), Fiber.join),
            ),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(transport.calls).toHaveLength(1);
    });

    test("a call whose region a generic function met by hand fails, outside the body and inside another", async () => {
        const { transport, withTransaction, run } = setup();
        const byHand = <Region>(tx: TransactionHandle<Region>) => {
            const Unrelated = Context.Service<Transaction<Region>, void>("unrelated");
            return Effect.provideService(Unrelated)(undefined)(tx.query("RETURN 1"));
        };
        let escaped: Effect.Effect<unknown, unknown> | undefined;
        await run(
            withTransaction((tx) =>
                Effect.sync(() => {
                    escaped = byHand(tx);
                }),
            ),
        );
        const outside = await Effect.runPromise(Effect.exit(escaped ?? Effect.void));
        const inAnother = await run(withTransaction(() => escaped ?? Effect.void));
        expect(failureOf(outside)).toStrictEqual(ended);
        expect(failureOf(inAnother)).toStrictEqual(ended);
        expect(transport.calls).toHaveLength(0);
    });

    test("a service of the caller's under the transaction's key does not admit a call, even while the body runs", async () => {
        // Review finding F28: the check called `includes` on whatever the key held.
        const { transport, withTransaction, run } = setup();
        const release = await Effect.runPromise(Deferred.make<void>());
        const captured = await Effect.runPromise(Deferred.make<Effect.Effect<unknown, unknown>>());
        const posing = <Region>(tx: TransactionHandle<Region>) => {
            const Posing = Context.Service<
                Transaction<Region>,
                { readonly includes: () => boolean }
            >("surrealdb/Transaction");
            return Effect.provideService(Posing)({ includes: () => true })(tx.query("RETURN 1"));
        };
        const body = run(
            withTransaction((tx) =>
                Effect.andThen(Deferred.succeed(captured, posing(tx)), Deferred.await(release)),
            ),
        );
        // Run from a runtime of its own while the body is still open.
        const escaped = await Effect.runPromise(Deferred.await(captured));
        const exit = await Effect.runPromise(Effect.exit(escaped));
        await Effect.runPromise(Deferred.succeed(release, undefined));
        await body;
        expect(failureOf(exit)).toStrictEqual(ended);
        expect(transport.calls).toHaveLength(0);
    });

    test("each refusal is an error of its own (review finding F39)", async () => {
        const { withTransaction, run } = setup();
        let kept: Effect.Effect<unknown, unknown> | undefined;
        const keep = <Region>(tx: TransactionHandle<Region>) => {
            const Unrelated = Context.Service<Transaction<Region>, void>("unrelated");
            kept = Effect.provideService(Unrelated)(undefined)(tx.query("RETURN 1"));
        };
        await run(withTransaction((tx) => Effect.sync(() => keep(tx))));
        const first = failureOf(await Effect.runPromise(Effect.exit(kept ?? Effect.void)));
        const second = failureOf(await Effect.runPromise(Effect.exit(kept ?? Effect.void)));
        expect(first).toStrictEqual(ended);
        expect(second).toStrictEqual(ended);
        expect(first).not.toBe(second);
    });

    test("a transaction's calls still run inside a transaction nested in its body", async () => {
        const { transport, transactions, withTransaction, run } = setup();
        const exit = await run(
            withTransaction((outer) => withTransaction(() => outer.query("RETURN 1"))),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(transport.calls).toHaveLength(1);
        expect(transport.calls[0]?.transaction).toBe(sealedTransaction("tx-1"));
        expect(kinds(transactions.steps)).toStrictEqual(["begin", "begin", "commit", "commit"]);
    });
});

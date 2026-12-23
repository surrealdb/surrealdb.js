/**
 * The session's check (`session-closed` in `v3/TYPES.md`) on what `parts.ts` gives a session: a
 * batch, an interactive transaction, a live query and an attached one. A session that was
 * detached sends nothing for any of them, and a transaction's calls stop when its session is
 * detached in the middle of its body. That a route carries its check is proved by type in
 * `typecheck/client/transaction.ts`; these tests cover what the check does when it runs.
 */
import { describe, expect, test } from "bun:test";
import { Table, Uuid } from "@surrealdb/sqon";
import { Deferred, Effect, Exit, Fiber, Layer, type Scope, Stream } from "effect";
import { LiveQueryId } from "../../../../sdk/src/Brand.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { SurrealUsageError } from "../../../../sdk/src/errors.ts";
import { partsOn } from "../../../../sdk/src/parts.ts";
import type { SessionParts } from "../../../../sdk/src/Session.ts";
import {
    failureOf,
    ok,
    scriptedLive,
    scriptedStreaming,
    scriptedTransactions,
    scriptedTransport,
    sealedSession,
    sealedTransaction,
} from "./tx-live-fakes.ts";

const closed = new SurrealUsageError({ reason: "session-closed" });

/** A session whose check refuses every call once `detached` is set. */
const setup = () => {
    const state = { detached: false };
    // The answer of a batch, with the server's answers for its BEGIN and COMMIT.
    const transport = scriptedTransport(() => Effect.succeed([ok(null), ok("answer"), ok(null)]));
    const transactions = scriptedTransactions(transport.shape.connection);
    const streaming = scriptedStreaming(transport.shape.connection, [1, 2, 3]);
    const live = scriptedLive(transport.shape.connection, () => Stream.never);
    const parts = partsOn({
        transport: transport.shape,
        session: sealedSession("s-1"),
        admit: Effect.suspend(() => (state.detached ? Effect.fail(closed) : Effect.void)),
    });
    const capabilities = Layer.mergeAll(
        Layer.succeed(Capability.Transactions, transactions.shape),
        Layer.succeed(Capability.Streaming, streaming.shape),
        Layer.succeed(Capability.Live, live.shape),
    );
    const run = <A, E>(
        effect: Effect.Effect<
            A,
            E,
            Capability.Transactions | Capability.Streaming | Capability.Live | Scope.Scope
        >,
    ) => Effect.runPromise(Effect.exit(Effect.scoped(Effect.provide(effect, capabilities))));
    return { state, transport, transactions, streaming, live, parts, run };
};

describe("a session that was detached sends nothing", () => {
    test("transaction([...]) fails with session-closed, and no query is sent", async () => {
        const { state, transport, parts, run } = setup();
        state.detached = true;
        const exit = await run(parts.transaction(["RETURN 1"]));
        expect(failureOf(exit)).toStrictEqual(closed);
        expect(transport.calls).toHaveLength(0);
    });

    test("withTransaction fails with session-closed, and begins nothing", async () => {
        const { state, transactions, parts, run } = setup();
        state.detached = true;
        const exit = await run(parts.withTransaction((tx) => tx.query("RETURN 1")));
        expect(failureOf(exit)).toStrictEqual(closed);
        expect(transactions.steps).toHaveLength(0);
    });

    test("live fails with session-closed, and registers nothing", async () => {
        const { state, transport, live, parts, run } = setup();
        state.detached = true;
        const exit = await run(parts.live(new Table("person")));
        expect(failureOf(exit)).toStrictEqual(closed);
        expect(transport.calls).toHaveLength(0);
        expect(live.subscribed).toHaveLength(0);
    });

    test("liveOf fails with session-closed, and attaches to nothing", async () => {
        const { state, transport, live, parts, run } = setup();
        state.detached = true;
        const exit = await run(parts.liveOf(LiveQueryId("018f0f4e-0000-7000-8000-000000000001")));
        expect(failureOf(exit)).toStrictEqual(closed);
        expect(transport.calls).toHaveLength(0);
        expect(live.subscribed).toHaveLength(0);
    });
});

describe("a session detached in the middle of a transaction's body", () => {
    test("the next call on the handle fails with session-closed and is not sent; the transaction is cancelled", async () => {
        const { state, transport, transactions, parts, run } = setup();
        const exit = await run(
            parts.withTransaction((tx) =>
                Effect.gen(function* () {
                    yield* tx.query("RETURN 1");
                    state.detached = true;
                    return yield* tx.query("RETURN 2");
                }),
            ),
        );
        expect(failureOf(exit)).toStrictEqual(closed);
        expect(transport.calls).toHaveLength(1);
        expect(transactions.steps.map((step) => step.kind)).toStrictEqual(["begin", "cancel"]);
    });

    test("a stream of rows gives nothing more after the detach", async () => {
        const { state, parts, run } = setup();
        const seen: Array<unknown> = [];
        const exit = await run(
            parts.withTransaction((tx) =>
                Stream.runForEach(tx.queryRows("SELECT * FROM person"), (row) =>
                    Effect.sync(() => {
                        seen.push(row);
                        state.detached = true;
                    }),
                ),
            ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(failureOf(exit)).toStrictEqual(closed);
        expect(seen).toStrictEqual([1]);
    });
});

describe("a session that admits its calls", () => {
    test("each part sends on the session, through the session's own calls", async () => {
        const { transport, transactions, parts, run } = setup();
        const exit = await run(
            Effect.gen(function* () {
                const batch = yield* parts.transaction(["RETURN 1"]);
                const inside = yield* parts.withTransaction((tx) => tx.query("RETURN 2"));
                return { batch, inside };
            }),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(transport.calls.map((call) => call.session)).toStrictEqual([
            sealedSession("s-1"),
            sealedSession("s-1"),
        ]);
        expect(transactions.steps.map((step) => step.kind)).toStrictEqual(["begin", "commit"]);
    });
});

/**
 * Review finding F04: a session that waits for its start, as a background start does, sends
 * nothing until its check lets it, and what it sends comes after the start's `use` and `signin`.
 */
describe("a session that waits for its start sends each part after it", () => {
    const waiting = () => {
        const log: Array<string> = [];
        const transport = scriptedTransport((call) => {
            log.push(call.method);
            return Effect.succeed(
                typeof call.params[0] === "string" && call.params[0].startsWith("LIVE")
                    ? [ok(uuid)]
                    : [ok(null), ok("answer"), ok(null)],
            );
        });
        const transactions = scriptedTransactions(transport.shape.connection, {
            begin: () =>
                Effect.sync(() => {
                    log.push("begin");
                    return sealedTransactionFor(log);
                }),
            commit: () => Effect.sync(() => void log.push("commit")),
        });
        const live = scriptedLive(transport.shape.connection, () => {
            log.push("subscribe");
            return Stream.never;
        });
        return Effect.gen(function* () {
            const gate = yield* Deferred.make<void>();
            let started = false;
            const admit = Effect.suspend(() =>
                started
                    ? Effect.void
                    : Effect.andThen(
                          Deferred.await(gate),
                          Effect.sync(() => {
                              if (!started) log.push("use", "signin");
                              started = true;
                          }),
                      ),
            );
            const parts = partsOn({ transport: transport.shape, session: undefined, admit });
            const capabilities = Layer.mergeAll(
                Layer.succeed(Capability.Transactions, transactions.shape),
                Layer.succeed(Capability.Live, live.shape),
            );
            return { log, gate, parts, capabilities };
        });
    };
    const uuid = new Uuid("018f0f4e-0000-7000-8000-000000000001");
    const sealedTransactionFor = (log: ReadonlyArray<string>) =>
        sealedTransaction(`tx-${log.length}`);

    type Part = (
        parts: SessionParts,
    ) => Effect.Effect<unknown, unknown, Capability.Transactions | Capability.Live | Scope.Scope>;
    const cases: ReadonlyArray<readonly [string, Part, ReadonlyArray<string>]> = [
        ["transaction([...])", (parts: SessionParts) => parts.transaction(["RETURN 1"]), ["query"]],
        [
            "withTransaction, and a call on its handle",
            (parts: SessionParts) => parts.withTransaction((tx) => tx.query("RETURN 1")),
            ["begin", "query", "commit"],
        ],
        [
            "live",
            (parts: SessionParts) => Effect.asVoid(parts.live(new Table("person"))),
            ["query", "subscribe"],
        ],
        [
            "liveOf",
            (parts: SessionParts) => Effect.asVoid(parts.liveOf(LiveQueryId(uuid.toString()))),
            ["subscribe"],
        ],
    ];

    for (const [name, part, sent] of cases) {
        test(`${name} waits, then is written after use and signin`, async () => {
            const exit = await Effect.runPromise(
                Effect.exit(
                    Effect.scoped(
                        Effect.gen(function* () {
                            const { log, gate, parts, capabilities } = yield* waiting();
                            const fiber = yield* Effect.forkScoped(
                                Effect.provide(part(parts), capabilities),
                                { startImmediately: true },
                            );
                            yield* Effect.yieldNow;
                            const before = [...log];
                            yield* Deferred.succeed(gate, undefined);
                            yield* Fiber.join(fiber);
                            return { before, after: [...log] };
                        }),
                    ),
                ),
            );
            expect(Exit.isSuccess(exit)).toBe(true);
            if (Exit.isSuccess(exit)) {
                expect(exit.value.before).toStrictEqual([]);
                expect(exit.value.after).toStrictEqual(["use", "signin", ...sent]);
            }
        });
    }
});

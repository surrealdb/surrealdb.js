/**
 * Decision 33 through the client a caller builds: `Surreal.layer` over the scripted transport of
 * `surrealdb/testing`. The handle of `withTransaction` is revoked when the body ends, so a
 * call or a stream that leaves the body by a route a type cannot close fails with
 * `SurrealUsageError` `transaction-ended`, and nothing is sent. The routes are those
 * `v3/TYPES.md` names: a captured context, an outer finalizer, a pulled stream, a forked fiber
 * and a region met by hand.
 *
 * `unit/client/transaction-interactive.test.ts` has the same cases over `withTransactionOn` with
 * a stand-in handle; these run the client's own handle, as `Surreal` builds it.
 */
import { describe, expect, test } from "bun:test";
import {
    type Capability,
    type Connection,
    Surreal,
    type Transaction,
    type TransactionHandle,
} from "@surrealdb/effect";
import { layer, type Received, type Script, TestTransport } from "@surrealdb/effect/testing";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

/**
 * A query answers one statement. A stream of rows, sent as `ROWS`, answers three rows, which
 * the scripted transport gives one to a chunk, so a pull inside the body leaves rows after it.
 */
const script: Script = {
    query: (call) =>
        Effect.succeed(call.params[0] === "ROWS" ? [1, 2, 3] : [{ status: "OK", result: [1] }]),
};

const client = Layer.provideMerge(Surreal.layer(), layer({ script }));

type Needs = Surreal | TestTransport | Capability.All | Scope.Scope;

/** What the scripted server received, and the program's own answer. */
const run = <A, E>(program: (db: Connection) => Effect.Effect<A, E, Needs>) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const controls = yield* TestTransport;
                    const exit = yield* Effect.exit(program(db));
                    return { exit, received: yield* controls.received };
                }),
                client,
            ),
        ),
    );

const methods = (received: ReadonlyArray<Received>) => received.map((each) => each.call.method);

/** The calls sent after the transaction's own `commit` or `cancel`. */
const afterTheEnd = (received: ReadonlyArray<Received>) => {
    const end = received.findLastIndex(
        (each) => each.call.method === "commit" || each.call.method === "cancel",
    );
    return received.slice(end + 1);
};

const ended = (exit: Exit.Exit<unknown, unknown>) => {
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" ? found.value : exit;
};
const transactionEnded = { _tag: "SurrealUsageError", reason: "transaction-ended" };

describe("decision 33 through Surreal.layer: the handle is revoked when the body ends", () => {
    test("inside the body its calls and its streams run, in the transaction", async () => {
        const { exit, received } = await run((db) =>
            db.withTransaction((tx) => Stream.runCollect(tx.queryRows("ROWS"))),
        );
        expect(exit).toStrictEqual(Exit.succeed([1, 2, 3]));
        expect(methods(received)).toEqual(["begin", "query", "commit"]);
        expect(received[1]?.call.transaction).toBeDefined();
    });

    test("a call with the body's context attached to it, run after the body ended, fails and sends nothing", async () => {
        const { exit, received } = await run((db) =>
            Effect.gen(function* () {
                // The body's context is taken by a function that can name the region.
                const capture = <Region>(tx: TransactionHandle<Region>) =>
                    Effect.map(Effect.context<Transaction<Region>>(), (context) =>
                        Effect.provideContext(tx.query("RETURN 1"), context),
                    );
                const leaked = yield* db.withTransaction((tx) => capture(tx));
                return yield* leaked;
            }),
        );
        expect(ended(exit)).toMatchObject(transactionEnded);
        expect(afterTheEnd(received)).toEqual([]);
    });

    test("a call from a finalizer registered in an outer scope fails and sends nothing", async () => {
        let late: Exit.Exit<unknown, unknown> | undefined;
        const { received } = await run((db) =>
            Effect.scoped(
                db.withTransaction((tx) =>
                    Effect.addFinalizer(() =>
                        Effect.map(Effect.exit(tx.query("RETURN 1")), (exit) => {
                            late = exit;
                        }),
                    ),
                ),
            ),
        );
        expect(late === undefined ? undefined : ended(late)).toMatchObject(transactionEnded);
        expect(methods(received)).toEqual(["begin", "commit"]);
    });

    test("a stream of rows turned into a pull inside the body gives nothing after it", async () => {
        const { exit, received } = await run((db) =>
            Effect.gen(function* () {
                const pull = yield* db.withTransaction((tx) => Stream.toPull(tx.queryRows("ROWS")));
                return yield* pull;
            }),
        );
        expect(ended(exit)).toMatchObject(transactionEnded);
        expect(methods(received)).toEqual(["begin", "commit"]);
    });

    test("a stream pulled inside the body and again after it gives no row after it, though rows are left", async () => {
        const { exit, received } = await run((db) =>
            Effect.gen(function* () {
                const [pull, first] = yield* db.withTransaction((tx) =>
                    Effect.gen(function* () {
                        const pull = yield* Stream.toPull(tx.queryRows("ROWS"));
                        return [pull, yield* Effect.exit(pull)] as const;
                    }),
                );
                return [first, yield* Effect.exit(pull)] as const;
            }),
        );
        const [first, second] = Exit.isSuccess(exit) ? exit.value : [undefined, undefined];
        expect(first).toStrictEqual(Exit.succeed([1]));
        expect(second === undefined ? undefined : ended(second)).toMatchObject(transactionEnded);
        expect(afterTheEnd(received)).toEqual([]);
    });

    test("a call from a fiber forked into an outer scope, run after the body ended, fails and sends nothing", async () => {
        const { exit, received } = await run((db) =>
            Effect.gen(function* () {
                const outer = yield* Effect.scope;
                const release = yield* Deferred.make<void>();
                const fiber = yield* db.withTransaction((tx) =>
                    Effect.forkIn(
                        Effect.andThen(Deferred.await(release), tx.query("RETURN 1")),
                        outer,
                    ),
                );
                yield* Deferred.succeed(release, undefined);
                return yield* Fiber.join(fiber);
            }),
        );
        expect(ended(exit)).toMatchObject(transactionEnded);
        expect(methods(received)).toEqual(["begin", "commit"]);
    });

    test("a forked fiber that calls while the body still runs is in the transaction", async () => {
        const { exit, received } = await run((db) =>
            db.withTransaction((tx) =>
                Effect.flatMap(Effect.forkChild(tx.query("RETURN 1")), Fiber.join),
            ),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(methods(received)).toEqual(["begin", "query", "commit"]);
        expect(received[1]?.call.transaction).toBe(received[2]?.call.transaction);
    });

    test("a call whose region a generic function met by hand fails, outside the body and inside another", async () => {
        const byHand = <Region>(tx: TransactionHandle<Region>) => {
            const Unrelated = Context.Service<Transaction<Region>, void>("unrelated");
            return Effect.provideService(Unrelated)(undefined)(tx.query("RETURN 1"));
        };
        const { exit, received } = await run((db) =>
            Effect.gen(function* () {
                const escaped = yield* db.withTransaction((tx) => Effect.sync(() => byHand(tx)));
                const outside = yield* Effect.exit(escaped);
                const inAnother = yield* Effect.exit(db.withTransaction(() => escaped));
                return [outside, inAnother] as const;
            }),
        );
        const [outside, inAnother] = Exit.isSuccess(exit) ? exit.value : [undefined, undefined];
        expect(outside === undefined ? undefined : ended(outside)).toMatchObject(transactionEnded);
        expect(inAnother === undefined ? undefined : ended(inAnother)).toMatchObject(
            transactionEnded,
        );
        // Two transactions, and no call in either: the second is cancelled, as its body failed.
        expect(methods(received)).toEqual(["begin", "commit", "begin", "cancel"]);
    });

    test("a transaction's calls still run inside a transaction nested in its body", async () => {
        const { exit, received } = await run((db) =>
            db.withTransaction((outer) => db.withTransaction(() => outer.query("RETURN 1"))),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        const [firstBegin] = received;
        const query = received.find((each) => each.call.method === "query");
        expect(methods(received)).toEqual(["begin", "begin", "query", "commit", "commit"]);
        expect(firstBegin).toBeDefined();
        // The query is in the outer transaction, the one begun first.
        expect(query?.call.transaction).toBe(received[4]?.call.transaction);
    });
});

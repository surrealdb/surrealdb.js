/**
 * The 2.x integration tests of streamed queries, ported to 3.0 (`packages/tests/surrealdb/
 * integration/query/streaming.test.ts` and `streaming-views.test.ts`), over WebSocket against a
 * real server. A stream needs `Capability.Streaming`, so over HTTP it does not compile.
 *
 * What is not here, and why:
 * - statistics and types of each statement, and JSON mode: an answer is `unknown` until a
 *   decoder says what it is (decision 10), and a statement's time is not kept;
 * - `await using`, a signal and a builder's `rows()`: a stream is left by its scope or by
 *   interruption, and there are no builders (decision 9);
 * - the server's slot freed by `query_cancel` and a read parked on the server: the transport's
 *   (`unit/transport/routing.test.ts`), and `streaming-intent.test.ts` likewise;
 * - a live query registered through a query: the transaction lane's.
 *
 * Needs the `surreal` binary. Run from `packages/tests/surrealdb`:
 * `bun test ./integration/client/streams.test.ts`, or `bun run v3:integration` from the root.
 */
import { afterAll, beforeAll, describe, expect } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import {
    Auth,
    type CallFailure,
    type Capability,
    Database,
    Duration,
    Namespace,
    type StartupFailure,
    Surreal,
    Table,
} from "../../../../sdk/src/index.ts";
import { startHookLimit } from "../limits.ts";
import { streaming, testOn } from "../server-version.ts";
import { type Server, start } from "./server.ts";

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

const root = { username: "root", password: Redacted.make("root") } as const;
const namespace = Namespace("streams");
let databases = 0;

/** Streams need `Capability.Streaming`, which the WebSocket layer provides. */
const layerOf = (database: Database): Layer.Layer<Surreal | Capability.All, StartupFailure> =>
    Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {
        namespace,
        database,
        auth: Auth.provider(Effect.succeed(root)),
    });

/**
 * Defines the namespace and the database the client selected: a 3.x server needs both. The name is
 * written into the text: a 2.x server takes no parameter where a name goes.
 */
const defined = Effect.gen(function* () {
    const db = yield* Surreal;
    const [name] = yield* db.query("RETURN session::db()");
    yield* db.query(
        `DEFINE NAMESPACE IF NOT EXISTS streams; USE NS streams; DEFINE DATABASE IF NOT EXISTS ${String(name)}`,
    );
});

/** Runs a program against a client of its own, on a fresh database. */
const run = <A, E>(
    program: (db: Surreal["Service"]) => Effect.Effect<A, E, Surreal | Capability.All>,
): Promise<Exit.Exit<A, E | StartupFailure | CallFailure>> =>
    Effect.runPromiseExit(
        Effect.scoped(
            Effect.provide(
                Effect.gen(function* () {
                    yield* defined;
                    return yield* program(yield* Surreal);
                }),
                layerOf(Database(`test${++databases}`)),
            ),
        ),
    );

const value = <A, E>(exit: Exit.Exit<A, E>): A => {
    if (Exit.isSuccess(exit)) return exit.value;
    throw new Error(`expected success, got ${Cause.pretty(exit.cause)}`);
};

const text = "SELECT VALUE v FROM n ORDER BY v; RETURN NONE; THROW 'no'; RETURN [4, 5]";
const seed = Effect.gen(function* () {
    yield* (yield* Surreal).insert(new Table("n"), { content: [{ v: 1 }, { v: 2 }, { v: 3 }] });
});

describe("streamed queries (2.x streaming.test.ts, streaming-views.test.ts), over WebSocket", () => {
    testOn(streaming)(
        "a streamed answer is the buffered answer, statement by statement, a failure in its place",
        async () => {
            const got = value(
                await run((db) =>
                    Effect.gen(function* () {
                        yield* seed;
                        const buffered = yield* db.queryAnswers(text);
                        const chunks = Array.from(yield* Stream.runCollect(db.queryStream(text)));
                        return { buffered, chunks };
                    }),
                ),
            );
            // Rebuild each statement from its chunks, as 2.x rebuilt results from frames.
            const rebuilt = got.buffered.map((_, statement) => {
                const own = got.chunks.filter((chunk) => chunk.statement === statement);
                const failed = own.find((chunk) => chunk.kind === "failed");
                if (failed !== undefined) return { ok: false, tag: failed.error._tag };
                const single = own.find((chunk) => chunk.kind === "single");
                if (single !== undefined) return { ok: true, value: single.value };
                return {
                    ok: true,
                    value: own.flatMap((chunk) => (chunk.kind === "rows" ? chunk.rows : [])),
                };
            });
            expect(rebuilt).toEqual(
                got.buffered.map((answer) =>
                    answer.ok
                        ? { ok: true, value: answer.value }
                        : { ok: false, tag: answer.error._tag },
                ),
            );
            expect(rebuilt[2]).toEqual({ ok: false, tag: "SurrealThrownError" });
        },
    );

    testOn(streaming)(
        "rows are the rows the buffered query gives, and a NONE statement is no row",
        async () => {
            const got = value(
                await run((db) =>
                    Effect.gen(function* () {
                        yield* seed;
                        const rows = yield* Stream.runCollect(
                            db.queryRows("SELECT VALUE v FROM n ORDER BY v"),
                        );
                        const none = yield* Stream.runCollect(db.queryRows("RETURN NONE"));
                        const [buffered] = yield* db.query("SELECT VALUE v FROM n ORDER BY v");
                        return { rows: Array.from(rows), none: Array.from(none), buffered };
                    }),
                ),
            );
            expect(got.rows).toEqual([1, 2, 3]);
            expect(got.buffered).toEqual(got.rows);
            expect(got.none).toStrictEqual([]);
        },
    );

    testOn(streaming)(
        "a failing statement fails the rows after the rows that preceded it",
        async () => {
            const got = value(
                await run((db) =>
                    Effect.gen(function* () {
                        yield* seed;
                        const seen: Array<unknown> = [];
                        const error = yield* Effect.flip(
                            Stream.runForEach(
                                db.queryRows(
                                    "SELECT VALUE v FROM n ORDER BY v; THROW 'stream error'",
                                ),
                                (row) => Effect.sync(() => seen.push(row)),
                            ),
                        );
                        return { seen, error };
                    }),
                ),
            );
            expect(got.seen).toEqual([1, 2, 3]);
            expect(got.error).toMatchObject({
                _tag: "SurrealThrownError",
                message: "An error occurred: stream error",
            });
        },
    );

    testOn(streaming)(
        "queryStatements gives each statement once final, its rows whole, with the server's time, until one fails",
        async () => {
            const got = value(
                await run((db) =>
                    Effect.gen(function* () {
                        yield* seed;
                        const seen: Array<unknown> = [];
                        const exit = yield* Effect.exit(
                            Stream.runForEach(db.queryStatements(text), (statement) =>
                                Effect.sync(() => seen.push(statement)),
                            ),
                        );
                        return { seen, exit };
                    }),
                ),
            );
            expect(got.seen).toEqual([
                {
                    index: 0,
                    value: [1, 2, 3],
                    single: false,
                    type: "other",
                    stats: expect.objectContaining({ duration: expect.any(Duration) }),
                },
                {
                    index: 1,
                    value: undefined,
                    single: true,
                    type: "other",
                    stats: expect.objectContaining({ recordsReceived: -1 }),
                },
            ]);
            const found = Exit.findErrorOption(got.exit);
            expect(found._tag === "Some" && found.value._tag).toBe("SurrealThrownError");
            expect(found._tag === "Some" && Reflect.get(found.value, "statement")).toBe(2);
        },
    );

    testOn(streaming)("leaving part way leaves the connection usable at once", async () => {
        const got = value(
            await run((db) =>
                Effect.gen(function* () {
                    yield* seed;
                    const first = yield* Stream.runCollect(
                        Stream.take(db.queryRows("SELECT VALUE v FROM n ORDER BY v"), 1),
                    );
                    const after = yield* db.query("RETURN 'still here'");
                    return { first: Array.from(first), after };
                }),
            ),
        );
        expect(got.first).toEqual([1]);
        expect(got.after).toEqual(["still here"]);
    });
});

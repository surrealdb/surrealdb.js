/**
 * Ported from `packages/tests/surrealdb/integration/query/streaming-intent.test.ts` of 2.2.2: a
 * stream asked for is streamed wherever the server can, inside a transaction too, against a real
 * server over WebSocket. Each case keeps its 2.x name.
 *
 * In 2.2.2 the driver's `streaming` option decided whether a query merely awaited was streamed.
 * In 3.0 the caller decides by what it calls: `query` is never streamed and `queryStream` always
 * asks to be (`unit/transport/streaming.test.ts`), so "in spite of the driver being configured
 * not to" is `queryStream` with no option at all. A server before 3.3.0 cannot stream: there
 * `queryStream` fails with `SurrealUnsupportedFeatureError` and sends nothing, by its version
 * (decision 30), where 2.2.2 answered it buffered.
 *
 * A server that denies `query_stream` (`--deny-rpc query_stream`) never runs the stream, which is
 * answered buffered, as 2.2.2 answered it. A caller turned away (`--deny-arbitrary-query guest`) is
 * not the server being unable: the refusal is the stream's failure, and it is not asked again as a
 * buffered query (`unit/client/streaming-intent.test.ts`, "a refusal that is not the server being
 * unable is not asked again").
 *
 * Needs the `surreal` binary. Run from `packages/tests/surrealdb`:
 * `bun test ./integration/client/streaming-intent.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import type * as Capability from "../../../../sdk/src/Capability.ts";
import { Auth, Database, Namespace, Surreal } from "../../../../sdk/src/index.ts";
import type { StreamChunk } from "../../../../sdk/src/transport/Transport.ts";
import { startHookLimit } from "../limits.ts";
import { serverBefore, streaming, testOn } from "../server-version.ts";
import { type Server, start } from "./server.ts";

const RECORDS = 120;
const root = { username: "root", password: Redacted.make("root") } as const;
const streams = testOn(streaming);

let database = 0;

/** Runs `body` on a client of a fresh database of `server`, seeded with the records. */
const seeded = <A, E>(
    server: Server,
    body: (
        db: Surreal["Service"],
    ) => Effect.Effect<A, E, Capability.Streaming | Capability.Transactions>,
) => {
    database += 1;
    const name = `intent${database}`;
    return Effect.runPromiseExit(
        Effect.scoped(
            Effect.provide(
                Effect.flatMap(Effect.service(Surreal), (db) =>
                    Effect.andThen(
                        db.query(
                            `DEFINE NAMESPACE IF NOT EXISTS intent; USE NS intent; DEFINE DATABASE IF NOT EXISTS ${name}; USE DB ${name}; FOR $n IN 1..=${RECORDS} { CREATE wide SET n = $n }`,
                        ),
                        body(db),
                    ),
                ),
                Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {
                    namespace: Namespace("intent"),
                    database: Database(name),
                    auth: Auth.provider(Effect.succeed(root)),
                }),
            ),
        ),
    );
};

/** How many rows a stream gave, and in how many chunks of rows. */
const read = <E, R>(chunks: Stream.Stream<StreamChunk, E, R>) =>
    Effect.map(Stream.runCollect(chunks), (all) => {
        let rows = 0;
        let batches = 0;
        for (const chunk of all) {
            if (chunk.kind === "rows") {
                rows += chunk.rows.length;
                batches += 1;
            } else if (chunk.kind === "single" && Array.isArray(chunk.value)) {
                rows += chunk.value.length;
            }
        }
        return { rows, batches };
    });

const value = <A, E>(exit: Exit.Exit<A, E>): A => {
    if (Exit.isSuccess(exit)) return exit.value;
    throw new Error(`the program failed: ${String(exit.cause)}`);
};

describe("asking for a stream, against the server", () => {
    let server: Server;
    beforeAll(async () => {
        server = await start();
    }, startHookLimit);
    afterAll(async () => {
        await server.stop();
    });

    streams("is streamed inside a transaction, where a query merely awaited is not", async () => {
        const result = value(
            await seeded(server, (db) =>
                Effect.gen(function* () {
                    const inside = yield* db.withTransaction((tx) =>
                        Effect.gen(function* () {
                            const [awaited] = yield* tx.query("SELECT * FROM wide ORDER BY id");
                            const asked = yield* read(
                                tx.queryStream("SELECT * FROM wide ORDER BY id"),
                            );
                            // What a stream inside a transaction wrote is what it commits.
                            yield* Stream.runDrain(tx.queryStream("UPDATE wide SET seen = true"));
                            return { awaited, asked };
                        }),
                    );
                    const [seen] = yield* db.query(
                        "SELECT count() FROM wide WHERE seen = true GROUP ALL",
                    );
                    return { ...inside, seen };
                }),
            ),
        );
        expect(Array.isArray(result.awaited) ? result.awaited.length : -1).toBe(RECORDS);
        expect(result.asked.rows).toBe(RECORDS);
        expect(result.asked.batches).toBeGreaterThan(0);
        expect(result.seen).toEqual([{ count: RECORDS }]);
    });

    streams("is streamed in spite of the driver being configured not to", async () => {
        const asked = value(
            await seeded(server, (db) => read(db.queryStream("SELECT * FROM wide ORDER BY id"))),
        );
        expect(asked.rows).toBe(RECORDS);
        expect(asked.batches).toBeGreaterThan(0);
    });

    streams("a builder's stream is asked for as a query's is", async () => {
        // A builder's stream is `queryStream` on the statement's text (decision 9).
        const asked = value(
            await seeded(server, (db) => read(db.queryStream("SELECT * FROM wide"))),
        );
        expect(asked.rows).toBe(RECORDS);
        expect(asked.batches).toBeGreaterThan(0);
    });

    test("a server which is known to predate streaming is never asked to stream", async () => {
        const exit = await seeded(server, (db) => Stream.runDrain(db.queryStream("RETURN 1")));
        const found = Exit.findErrorOption(exit);
        const tag = found._tag === "Some" ? Reflect.get(Object(found.value), "_tag") : "none";
        // A server that streams streams; one before 3.3.0 is refused by its version.
        expect(tag).toBe(serverBefore("3.3.0") ? "SurrealUnsupportedFeatureError" : "none");
    });
});

describe("on a server which denies the method", () => {
    // Started only where its test runs: a server before 3.3.0 has no `--deny-rpc` to start with.
    let server: Server | undefined;
    beforeAll(async () => {
        if (!serverBefore(streaming.from)) server = await start(["--deny-rpc", "query_stream"]);
    }, startHookLimit);
    afterAll(async () => {
        await server?.stop();
    });

    streams("is still answered, buffered, and so is a query merely awaited", async () => {
        if (server === undefined) throw new Error("the server was not started");
        const result = value(
            await seeded(server, (db) =>
                Effect.gen(function* () {
                    const asked = yield* read(db.queryStream("SELECT * FROM wide ORDER BY id"));
                    const [awaited] = yield* db.query("SELECT * FROM wide ORDER BY id");
                    return { asked, awaited };
                }),
            ),
        );
        // The server cannot stream it, so the rows come buffered, in one batch.
        expect(result.asked.rows).toBe(RECORDS);
        expect(result.asked.batches).toBe(1);
        expect(Array.isArray(result.awaited) ? result.awaited.length : -1).toBe(RECORDS);
    });
});

describe("on a server which turns a caller away", () => {
    // Started only where its test runs, as above.
    let server: Server | undefined;
    beforeAll(async () => {
        if (!serverBefore(streaming.from)) {
            server = await start(["--deny-arbitrary-query", "guest"]);
        }
    }, startHookLimit);
    afterAll(async () => {
        await server?.stop();
    });

    streams(
        "a caller refused is not the server being unable, and may sign in and stream",
        async () => {
            if (server === undefined) throw new Error("the server was not started");
            const exit = await Effect.runPromiseExit(
                Effect.scoped(
                    Effect.provide(
                        Effect.gen(function* () {
                            const db = yield* Surreal;
                            const refused = yield* Effect.exit(
                                Stream.runDrain(db.queryStream("RETURN 1")),
                            );
                            // The same socket, as someone who is allowed.
                            yield* db.signin(root);
                            const rows = Array.from(
                                yield* Stream.runCollect(db.queryRows("RETURN [1, 2]")),
                            );
                            return { refused, rows };
                        }),
                        Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {}),
                    ),
                ),
            );
            const { refused, rows } = value(exit);
            const found = Exit.findErrorOption(refused);
            expect(found._tag === "Some" ? Reflect.get(Object(found.value), "_tag") : "none").toBe(
                "SurrealNotAllowedError",
            );
            expect(rows).toEqual([1, 2]);
        },
    );
});

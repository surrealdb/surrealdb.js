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
import { beforeAll, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";
import { type Server, server as start, stopAfterFile } from "../harness-host.ts";
import { startHookLimit } from "../limits.ts";
import { serverBefore, streaming, testOn } from "../server-version.ts";
import { RECORDS, read, seeded, value } from "./streaming-intent.ts";

const streams = testOn(streaming);
describe("asking for a stream, against the server", () => {
    let server: Server;
    beforeAll(async () => {
        server = await start();
    }, startHookLimit);
    stopAfterFile();

    streams("is streamed inside a transaction, where a query merely awaited is not", async () => {
        const result = value(
            await seeded({ port: Number(new URL(server.ws).port) }, (db) =>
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
            await seeded({ port: Number(new URL(server.ws).port) }, (db) =>
                read(db.queryStream("SELECT * FROM wide ORDER BY id")),
            ),
        );
        expect(asked.rows).toBe(RECORDS);
        expect(asked.batches).toBeGreaterThan(0);
    });

    streams("a builder's stream is asked for as a query's is", async () => {
        // A builder's stream is `queryStream` on the statement's text (decision 9).
        const asked = value(
            await seeded({ port: Number(new URL(server.ws).port) }, (db) =>
                read(db.queryStream("SELECT * FROM wide")),
            ),
        );
        expect(asked.rows).toBe(RECORDS);
        expect(asked.batches).toBeGreaterThan(0);
    });

    test("a server which is known to predate streaming is never asked to stream", async () => {
        const exit = await seeded({ port: Number(new URL(server.ws).port) }, (db) =>
            Stream.runDrain(db.queryStream("RETURN 1")),
        );
        const found = Exit.findErrorOption(exit);
        const tag = found._tag === "Some" ? Reflect.get(Object(found.value), "_tag") : "none";
        // A server that streams streams; one before 3.3.0 is refused by its version.
        expect(tag).toBe(serverBefore("3.3.0") ? "SurrealUnsupportedFeatureError" : "none");
    });
});

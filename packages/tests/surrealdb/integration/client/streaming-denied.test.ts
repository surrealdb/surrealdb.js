import { afterAll, beforeAll, describe, expect } from "bun:test";
import { Surreal } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";
import { startHookLimit } from "../limits.ts";
import { serverBefore, streaming, testOn } from "../server-version.ts";
import { type Server, start } from "./server.ts";
import { RECORDS, read, root, seeded, value } from "./streaming-intent.ts";

const streams = testOn(streaming);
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

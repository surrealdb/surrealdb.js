/**
 * Ported from `packages/tests/surrealdb/unit/streaming/intent.test.ts` of 2.2.2: only the call that
 * asks for a stream sends a streamed query. 2.2.2 handed the engine `stream: true` from
 * `Query#stream`; in 3.0 the caller asks by what it calls, `queryStream`, `queryStatements` or
 * `queryRows`, each under `Capability.Streaming`, and the WebSocket transport sends `query_stream`
 * for those alone. A signal is interruption (decision 20), and a builder's `stream()` is
 * `queryStream` on the statement's text (decision 9; row `SelectPromise#stream`). Against a
 * scripted server under the test clock.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import type * as Capability from "../../../../sdk/src/Capability.ts";
import { Table } from "../../../../sdk/src/index.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { run, settle } from "../transport/clock.ts";
import { type FakeServer, fakeServer } from "../transport/fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";

/** Answers every call the server holds: a streamed query with one row, any other with `[[]]`. */
const answerAll = (server: FakeServer): void => {
    for (const request of server.received) {
        if (request.method === "version") continue;
        if (!server.pending(request.method).includes(request)) continue;
        if (request.method === "query_stream") {
            server.frame(request, { stream: "begin" });
            server.frame(request, { stream: "rows", index: 0, values: [{ n: 1 }] });
            server.frame(request, { stream: "finished", index: 0 });
            server.frame(request, { stream: "end" });
        } else {
            server.result(
                request,
                request.method === "query" ? [{ status: "OK", result: [] }] : [],
            );
        }
    }
};

/** Runs each call in turn, answering what it sends, and gives the methods the server was sent. */
const methodsOf = (
    calls: (
        db: Surreal["Service"],
    ) => ReadonlyArray<Effect.Effect<unknown, unknown, Capability.Streaming>>,
) => {
    const server = fakeServer({ version: "surrealdb-3.3.4" });
    return run(
        Effect.provide(
            Effect.gen(function* () {
                const db = yield* Surreal;
                for (const call of calls(db)) {
                    const fiber = yield* Effect.forkScoped(Effect.exit(call));
                    yield* settle;
                    answerAll(server);
                    yield* settle;
                    yield* Fiber.join(fiber);
                }
                return server.received
                    .map((request) => request.method)
                    .filter((method) => method !== "version");
            }),
            Surreal.layerWebSocket(url, {
                reconnect: Schedule.recurs(0),
                transport: { dial: server.dial },
            }),
        ),
    );
};

const text = "SELECT * FROM person";

describe("asking for a stream (2.x unit/streaming/intent.test.ts)", () => {
    test("stream() asks the engine for one, and nothing else does", async () => {
        const methods = await methodsOf((db) => [
            db.query(text),
            db.queryAnswers(text),
            Stream.runDrain(db.queryStream(text)),
            Stream.runDrain(db.queryStatements(text)),
            Stream.runDrain(db.queryRows(text)),
        ]);
        expect(methods).toEqual(["query", "query", "query_stream", "query_stream", "query_stream"]);
    });

    test("is still asked for when the query is also abandoned by a signal", async () => {
        // A signal is interruption: a stream under a deadline is still asked for as a stream.
        const methods = await methodsOf((db) => [
            Stream.runDrain(db.queryStream(text)).pipe(Effect.timeout("1 minute")),
        ]);
        expect(methods).toEqual(["query_stream"]);
    });

    test("a builder's stream() asks for one, as the query it builds does", async () => {
        const methods = await methodsOf((db) => [
            db.select(new Table("person")),
            Stream.runDrain(db.queryStream(text)),
        ]);
        // `select` writes its statement and sends it as a buffered `query`.
        expect(methods).toEqual(["query", "query_stream"]);
    });
});

describe("a stream the server refuses to stream", () => {
    /** Runs `read` while the server refuses `query_stream` with `refusal`, and answers `query`. */
    const refused = (refusal: Record<string, unknown>, version = "surrealdb-3.3.4") => {
        const server = fakeServer({ version });
        return run(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const seen: Array<unknown> = [];
                    const reader = yield* Effect.forkScoped(
                        Effect.exit(
                            Stream.runForEach(db.queryRows(text), (row) =>
                                Effect.sync(() => seen.push(row)),
                            ),
                        ),
                    );
                    for (let turn = 0; turn < 4; turn += 1) {
                        yield* settle;
                        for (const request of server.pending("query_stream")) {
                            server.error(request, refusal);
                        }
                        for (const request of server.pending("query")) {
                            server.result(request, [
                                { status: "OK", time: "1ms", result: [{ n: 1 }, { n: 2 }] },
                            ]);
                        }
                    }
                    yield* settle;
                    const done = reader.pollUnsafe();
                    yield* Fiber.interrupt(reader);
                    const methods = server.received
                        .map((request) => request.method)
                        .filter((method) => method !== "version");
                    return { seen, done, methods };
                }),
                Surreal.layerWebSocket(url, {
                    reconnect: Schedule.recurs(0),
                    transport: { dial: server.dial },
                }),
            ),
        );
    };

    test("is answered buffered, as 2.2.2 answered it, when the server cannot stream it", async () => {
        const { seen, methods } = await refused({ code: -32601, message: "Method not found" });
        expect(methods).toEqual(["query_stream", "query"]);
        expect(seen).toEqual([{ n: 1 }, { n: 2 }]);
    });

    test("a refusal that is not the server being unable is not asked again", async () => {
        const { seen, methods } = await refused({
            code: -32000,
            kind: "NotAllowed",
            message: "Not allowed",
        });
        expect(methods).toEqual(["query_stream"]);
        expect(seen).toEqual([]);
    });
});

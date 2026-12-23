/**
 * Ported from `packages/tests/surrealdb/unit/streaming/parity.test.ts` of 2.2.2, each case by its
 * 2.x name: what a reader sees of a streamed answer is what it sees of the same answer buffered.
 * In 3.0 the buffered answer is `queryAnswers`, sent as `query`, and the streamed one
 * `queryStream`, sent as `query_stream`; both from one scripted server over WebSocket, under the
 * test clock. Each is reduced to what a reader can observe of each statement: its value, or its
 * failure's tag and message.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import type { StatementAnswer } from "../../../../sdk/src/index.ts";
import type { StatementResult } from "../../../../sdk/src/StatementResult.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import type { StreamChunk } from "../../../../sdk/src/transport/Transport.ts";
import { run, settle } from "../transport/clock.ts";
import { type FakeServer, fakeServer } from "../transport/fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";

type Frame = Record<string, unknown>;

/** One statement as a reader sees it. */
const seenOf = (
    index: number,
    outcome:
        | { ok: true; value: unknown }
        | { ok: false; error: { readonly _tag: string; readonly message: string } },
) =>
    outcome.ok
        ? `value:${index}:${JSON.stringify(outcome.value)}`
        : `error:${index}:${outcome.error._tag}:${outcome.error.message}`;

/** The buffered answer, statement by statement. */
const ofAnswers = (answers: ReadonlyArray<StatementAnswer>): ReadonlyArray<string> =>
    answers.map((answer, index) => seenOf(index, answer));

/** The streamed answer, its chunks folded statement by statement. */
const ofChunks = (chunks: ReadonlyArray<StreamChunk>): ReadonlyArray<string> => {
    const rows = new Map<number, Array<unknown>>();
    const seen: Array<string> = [];
    for (const chunk of chunks) {
        switch (chunk.kind) {
            case "rows": {
                const held = rows.get(chunk.statement) ?? [];
                for (const row of chunk.rows) held.push(row);
                rows.set(chunk.statement, held);
                break;
            }
            case "single":
                seen.push(seenOf(chunk.statement, { ok: true, value: chunk.value }));
                break;
            case "finished":
                seen.push(
                    seenOf(chunk.statement, { ok: true, value: rows.get(chunk.statement) ?? [] }),
                );
                break;
            case "failed":
                seen.push(seenOf(chunk.statement, { ok: false, error: chunk.error }));
                break;
        }
    }
    return seen;
};

/**
 * The same answer both ways: `entries` as the server answers `query`, `frames` as it streams
 * `query_stream`. Gives what a reader sees of each, and the statements of the stream.
 */
const both = (entries: ReadonlyArray<Frame>, frames: ReadonlyArray<Frame>) => {
    const server: FakeServer = fakeServer({ version: "surrealdb-3.3.4" });
    return run(
        Effect.provide(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const answering = yield* Effect.forkScoped(db.queryAnswers("IRRELEVANT"));
                yield* settle;
                for (const request of server.pending("query")) server.result(request, entries);
                const answers = yield* Fiber.join(answering);
                const chunks: Array<StreamChunk> = [];
                const statements: Array<StatementResult> = [];
                const streaming = yield* Effect.forkScoped(
                    Stream.runForEach(db.queryStream("IRRELEVANT"), (chunk) =>
                        Effect.sync(() => chunks.push(chunk)),
                    ),
                );
                yield* settle;
                for (const request of server.pending("query_stream")) {
                    for (const frame of frames) server.frame(request, frame);
                }
                yield* Fiber.join(streaming);
                const folding = yield* Effect.forkScoped(
                    Stream.runForEach(db.queryStatements("IRRELEVANT"), (statement) =>
                        Effect.sync(() => statements.push(statement)),
                    ),
                );
                yield* settle;
                for (const request of server.pending("query_stream")) {
                    for (const frame of frames) server.frame(request, frame);
                }
                yield* Effect.exit(Fiber.join(folding));
                return { buffered: ofAnswers(answers), streamed: ofChunks(chunks), statements };
            }),
            Surreal.layerWebSocket(url, {
                reconnect: Schedule.recurs(0),
                transport: { dial: server.dial },
            }),
        ),
    );
};

describe("a streamed answer is observed as its buffered answer is (2.x unit/streaming/parity.test.ts)", () => {
    test("rows, a single value, an empty statement and a failed one", async () => {
        const { buffered, streamed } = await both(
            [
                {
                    status: "OK",
                    time: "1ms",
                    type: "other",
                    result: [{ n: 1 }, { n: 2 }, { n: 3 }],
                },
                { status: "OK", time: "1ms", type: "other", result: 42 },
                { status: "OK", time: "1ms", type: "other", result: [] },
                { status: "ERR", time: "1ms", result: "boom", kind: "Thrown" },
                { status: "OK", time: "1ms", type: "other", result: "after" },
            ],
            [
                { stream: "begin", statements: 5 },
                // Delivered in batches, as a server does for a large result.
                { stream: "rows", index: 0, values: [{ n: 1 }] },
                { stream: "rows", index: 0, values: [{ n: 2 }, { n: 3 }] },
                { stream: "finished", index: 0, time: "1ms", single: false },
                { stream: "value", index: 1, value: 42 },
                { stream: "finished", index: 1, time: "1ms", single: true },
                { stream: "finished", index: 2, time: "1ms", single: false },
                {
                    stream: "finished",
                    index: 3,
                    time: "1ms",
                    error: { code: -32006, message: "boom", kind: "Thrown" },
                },
                { stream: "value", index: 4, value: "after" },
                { stream: "finished", index: 4, time: "1ms", single: true },
                { stream: "end", results: 5, time: "2ms" },
            ],
        );
        expect(streamed).toEqual(buffered);
        // And the comparison has something in it: all five statements, one of them failed.
        expect(buffered).toHaveLength(5);
        expect(buffered.filter((entry) => entry.startsWith("error")).length).toBe(1);
    });

    test("a statement which streamed rows and one which streamed none", async () => {
        const { buffered, streamed } = await both(
            [
                { status: "OK", time: "1ms", type: "other", result: [] },
                { status: "OK", time: "1ms", type: "other", result: [{ id: 1 }] },
            ],
            [
                { stream: "begin", statements: 2 },
                { stream: "finished", index: 0, time: "1ms", single: false },
                { stream: "rows", index: 1, values: [{ id: 1 }] },
                { stream: "finished", index: 1, time: "1ms", single: false },
                { stream: "end", results: 2, time: "1ms" },
            ],
        );
        expect(streamed).toEqual(buffered);
    });

    test("a live query registration", async () => {
        const { buffered, streamed, statements } = await both(
            [{ status: "OK", time: "1ms", type: "live", result: "d5b7c0ee" }],
            [
                { stream: "begin", statements: 1 },
                { stream: "value", index: 0, value: "d5b7c0ee" },
                { stream: "finished", index: 0, time: "1ms", type: "live", single: true },
                { stream: "end", results: 1, time: "1ms" },
            ],
        );
        expect(streamed).toEqual(buffered);
        expect(statements.map((statement) => statement.type)).toEqual(["live"]);
    });
});

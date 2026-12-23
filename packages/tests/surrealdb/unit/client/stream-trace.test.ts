/**
 * Ported from `packages/tests/surrealdb/unit/streaming/trace.test.ts` of 2.2.2, its cases of a
 * trace on a stream's frames and on a websocket engine's streaming request, and `mergeTraces`,
 * each by its 2.x name. 2.2.2's `Query#trace(kinds).stream()` is `queryStream`'s `trace`, sent as
 * the third parameter of `query_stream`; each chunk carries what its frames reported, read into
 * one `trace`. Over WebSocket, from one scripted server, under the test clock.
 */
import { describe, expect, test } from "bun:test";
import { RecordId } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import type { StatementResult } from "../../../../sdk/src/StatementResult.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { mergeTraces, type QueryTrace, type TraceKind } from "../../../../sdk/src/Trace.ts";
import type { StreamChunk } from "../../../../sdk/src/transport/Transport.ts";
import { run, settle } from "../transport/clock.ts";
import { type FakeServer, fakeServer } from "../transport/fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";
const post1 = new RecordId("post", 1);
const tagged = (key: string) => new RecordId("tagged", key);
const rust = new RecordId("tag", "rust");

type Frame = Record<string, unknown>;

/** Streams one query from a scripted server, and gives its chunks and what was sent. */
const streamed = (
    version: string,
    frames: ReadonlyArray<Frame>,
    trace: ReadonlyArray<TraceKind> | undefined,
) => {
    const statements: Array<StatementResult> = [];
    const server: FakeServer = fakeServer({ version });
    const sent: Array<unknown> = [];
    return run(
        Effect.provide(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const chunks: Array<StreamChunk> = [];
                const streaming = yield* Effect.forkScoped(
                    Stream.runForEach(
                        db.queryStream("SELECT * FROM post", trace === undefined ? {} : { trace }),
                        (chunk) => Effect.sync(() => chunks.push(chunk)),
                    ),
                );
                yield* settle;
                for (const request of server.pending("query_stream")) {
                    sent.push(request.params);
                    for (const frame of frames) server.frame(request, frame);
                }
                const exit = yield* Effect.exit(Fiber.join(streaming));
                // The same frames again, as the statements of the query.
                const folding = yield* Effect.forkScoped(
                    Stream.runForEach(
                        db.queryStatements(
                            "SELECT * FROM post",
                            trace === undefined ? {} : { trace },
                        ),
                        (statement) => Effect.sync(() => statements.push(statement)),
                    ),
                );
                yield* settle;
                for (const request of server.pending("query_stream")) {
                    for (const frame of frames) server.frame(request, frame);
                }
                yield* Effect.exit(Fiber.join(folding));
                return { chunks, sent, exit, statements };
            }),
            Surreal.layerWebSocket(url, {
                reconnect: Schedule.recurs(0),
                transport: { dial: server.dial },
            }),
        ),
    );
};

describe("collecting and deduplicating (2.x unit/streaming/trace.test.ts)", () => {
    const a: QueryTrace = {
        relations: [{ in: post1, edge: tagged("a"), out: rust }],
        variables: { x: 1 },
        truncated: ["links"],
    };
    const b: QueryTrace = {
        relations: [{ in: post1, edge: tagged("a"), out: rust }],
        variables: { y: 2 },
        partial: true,
    };
    const wire = (trace: QueryTrace) => ({
        ...trace,
        relations: trace.relations?.map((r) => [r.in, r.edge, r.out]),
    });

    test("merging keeps everything which was sent, in order, and changes neither", () => {
        const merged = mergeTraces([wire(a), wire(b)]);
        expect(merged?.relations).toHaveLength(2);
        expect(merged?.variables).toEqual({ x: 1, y: 2 });
        expect(merged?.partial).toBe(true);
        expect(merged?.truncated).toEqual(["links"]);
        expect(a.relations).toHaveLength(1);
        expect(mergeTraces([wire(b)])).toEqual(b);
        expect(mergeTraces([undefined, "no trace"])).toBeUndefined();
    });
});

describe("trace on streamed frames (2.x unit/streaming/trace.test.ts)", () => {
    test("rides on the chunk of the rows frame it came with", async () => {
        const { chunks, sent } = await streamed(
            "surrealdb-4.0.0",
            [
                { stream: "begin", statements: 1 },
                {
                    stream: "rows",
                    index: 0,
                    values: [1, 2],
                    trace: { relations: [[post1, tagged("a"), rust]] },
                },
                { stream: "rows", index: 0, values: [3] },
                {
                    stream: "finished",
                    index: 0,
                    time: "1ms",
                    type: "other",
                    single: false,
                    trace: { variables: { x: 1 }, partial: true },
                },
                { stream: "end", results: 1, time: "1ms" },
            ],
            [],
        );
        expect(sent).toHaveLength(1);
        expect(chunks.map((chunk) => chunk.kind)).toEqual(["rows", "rows", "finished"]);
        expect(chunks[0]?.kind === "rows" && chunks[0].trace?.relations).toEqual([
            { in: post1, edge: tagged("a"), out: rust },
        ]);
        // A frame which sent none has none, rather than inheriting the last one.
        expect(chunks[1]).not.toHaveProperty("trace");
        expect(chunks[2]?.kind === "finished" && chunks[2].trace).toEqual({
            variables: { x: 1 },
            partial: true,
        });
    });

    test("a single value and its finished frame are one chunk, so both ride on it", async () => {
        const { chunks } = await streamed(
            "surrealdb-4.0.0",
            [
                { stream: "begin", statements: 1 },
                { stream: "value", index: 0, value: 7, trace: { variables: { x: 1 } } },
                {
                    stream: "finished",
                    index: 0,
                    time: "1ms",
                    single: true,
                    trace: { variables: { y: 2 } },
                },
                { stream: "end", results: 1, time: "1ms" },
            ],
            ["variables"],
        );
        expect(chunks).toHaveLength(1);
        const [chunk] = chunks;
        expect(chunk?.kind).toBe("single");
        expect(chunk?.kind === "single" && chunk.trace?.variables).toEqual({ x: 1, y: 2 });
    });

    test("a chunk of a query which asked for no trace has no trace key at all", async () => {
        const { chunks, statements } = await streamed(
            "surrealdb-4.0.0",
            [
                { stream: "begin", statements: 1 },
                { stream: "rows", index: 0, values: [1] },
                { stream: "finished", index: 0, time: "1ms", single: false },
                { stream: "end", results: 1, time: "1ms" },
            ],
            undefined,
        );
        expect(chunks).toHaveLength(2);
        for (const chunk of chunks) expect(chunk).not.toHaveProperty("trace");
        expect(statements).toHaveLength(1);
        expect(statements[0]).not.toHaveProperty("trace");
    });
});

describe("trace on a websocket engine (2.x unit/streaming/trace.test.ts)", () => {
    const frames: ReadonlyArray<Frame> = [
        { stream: "begin", statements: 1 },
        { stream: "value", index: 0, value: 1 },
        { stream: "finished", index: 0, time: "1ms", single: true },
        { stream: "end", results: 1, time: "1ms" },
    ];

    test("asking for one sends it as an option of the streaming request", async () => {
        const { sent } = await streamed("surrealdb-4.0.0", frames, ["links", "relations"]);
        expect(sent[0]).toEqual(["SELECT * FROM post", {}, { trace: ["relations", "links"] }]);
        // None named asks for every kind.
        const every = await streamed("surrealdb-4.0.0", frames, []);
        expect(every.sent[0]).toEqual([
            "SELECT * FROM post",
            {},
            { trace: ["relations", "references", "links", "variables", "subscriptions"] },
        ]);
    });

    test("a query which asks for none sends no options, as before", async () => {
        const { sent } = await streamed("surrealdb-4.0.0", frames, undefined);
        expect(sent[0]).toEqual(["SELECT * FROM post", {}]);
    });

    test("a buffered answer carries the trace of each result", async () => {
        // A server that cannot stream this query answers it buffered, as 2.2.2 answered it.
        const server: FakeServer = fakeServer({ version: "surrealdb-4.0.0" });
        const sent: Array<unknown> = [];
        const chunks = await run(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const reader = yield* Effect.forkScoped(
                        Stream.runCollect(db.queryStream("SELECT * FROM post", { trace: [] })),
                    );
                    for (let turn = 0; turn < 4; turn += 1) {
                        yield* settle;
                        for (const request of server.pending("query_stream")) {
                            server.error(request, { code: -32601, message: "Method not found" });
                        }
                        for (const request of server.pending("query")) {
                            sent.push(request.params);
                            server.result(request, [
                                {
                                    status: "OK",
                                    time: "1ms",
                                    result: [1],
                                    trace: { relations: [[post1, tagged("a"), rust]] },
                                },
                                { status: "OK", time: "1ms", result: 2 },
                            ]);
                        }
                    }
                    return yield* Fiber.join(reader);
                }),
                Surreal.layerWebSocket(url, {
                    reconnect: Schedule.recurs(0),
                    transport: { dial: server.dial },
                }),
            ),
        );
        expect(sent).toEqual([
            [
                "SELECT * FROM post",
                {},
                { trace: ["relations", "references", "links", "variables", "subscriptions"] },
            ],
        ]);
        expect(chunks.map((chunk) => chunk.kind)).toEqual(["rows", "finished", "single"]);
        expect(chunks[1]?.kind === "finished" && chunks[1].trace?.relations).toEqual([
            { in: post1, edge: tagged("a"), out: rust },
        ]);
        expect(chunks[2]).not.toHaveProperty("trace");
    });

    test("a server before 4.0 is refused one, and nothing is sent", async () => {
        const { sent, exit } = await streamed("surrealdb-3.3.4", frames, []);
        expect(sent).toEqual([]);
        expect(exit._tag).toBe("Failure");
        expect(JSON.stringify(exit)).toContain("SurrealUnsupportedFeatureError");
    });
});

describe("Query.trace() (2.x unit/streaming/trace.test.ts)", () => {
    test("statements() carries it on each statement once it is final", async () => {
        const { statements } = await streamed(
            "surrealdb-4.0.0",
            [
                { stream: "begin", statements: 3 },
                {
                    stream: "rows",
                    index: 0,
                    values: ["a", "b"],
                    trace: { relations: [[post1, tagged("a"), rust]] },
                },
                {
                    stream: "rows",
                    index: 0,
                    values: ["c"],
                    trace: {
                        relations: [
                            [post1, tagged("a"), rust],
                            [post1, tagged("b"), rust],
                        ],
                    },
                },
                {
                    stream: "finished",
                    index: 0,
                    time: "1ms",
                    single: false,
                    trace: { variables: { x: 1 }, partial: true },
                },
                { stream: "value", index: 1, value: 1, trace: { variables: { y: 2 } } },
                { stream: "finished", index: 1, time: "1ms", single: true },
                { stream: "rows", index: 2, values: [3] },
                { stream: "finished", index: 2, time: "1ms", single: false },
                { stream: "end", results: 3, time: "1ms" },
            ],
            [],
        );
        expect(statements.map((statement) => statement.index)).toEqual([0, 1, 2]);
        expect(statements[0]?.value).toEqual(["a", "b", "c"]);
        expect(statements[0]?.trace?.relations).toHaveLength(3);
        expect(statements[0]?.trace?.variables).toEqual({ x: 1 });
        expect(statements[0]?.trace?.partial).toBe(true);
        expect(statements[1]?.trace).toEqual({ variables: { y: 2 } });
        expect(statements[2]).not.toHaveProperty("trace");
    });
});

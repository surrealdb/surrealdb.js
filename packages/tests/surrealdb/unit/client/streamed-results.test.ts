/**
 * Ported from `packages/tests/surrealdb/unit/streaming/results.test.ts` of 2.2.2: what the client
 * builds out of a streamed answer, from the frames a scripted server sends over WebSocket, under
 * the test clock.
 *
 * 2.2.2 collected a streamed answer with `Query#collect` and `Query#responses`. In 3.0 a buffered
 * `query` is never streamed (`unit/transport/streaming.test.ts`), so a streamed answer is read
 * through `queryStatements`, each statement's whole result once it is final (ruling 6), through
 * `queryRows`, and through `queryStream`, the chunks as they come. `collect(1)`, which picked a
 * statement by its index, is the statement's `index`.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as Capability from "../../../../sdk/src/Capability.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { run, settle } from "../transport/clock.ts";
import { type FakeServer, fakeServer } from "../transport/fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";

type Frame = Record<string, unknown>;

// Built afresh per query, as 2.2.2's were, so that no case reads what another changed.
const twoStatements = (): ReadonlyArray<Frame> => [
    { stream: "begin", statements: 2 },
    { stream: "rows", index: 0, values: [{ n: 1 }, { n: 2 }] },
    { stream: "rows", index: 0, values: [{ n: 3 }] },
    { stream: "finished", index: 0, time: "1ms", type: "other", single: false },
    { stream: "value", index: 1, value: 42 },
    { stream: "finished", index: 1, time: "1ms", type: "other", single: true },
    { stream: "end", results: 2, time: "2ms" },
];

const failingStatement = (): ReadonlyArray<Frame> => [
    { stream: "begin", statements: 2 },
    { stream: "rows", index: 0, values: [{ n: 1 }] },
    {
        stream: "finished",
        index: 0,
        time: "1ms",
        error: { code: -32006, message: "An error occurred: nope", kind: "Thrown" },
    },
    { stream: "value", index: 1, value: 7 },
    { stream: "finished", index: 1, time: "1ms", type: "other", single: true },
    { stream: "end", results: 2, time: "2ms" },
];

/**
 * Reads `read` of the client while the server answers its one streamed query with `frames`, and
 * gives what it read and how it ended.
 */
const streamed = <A>(
    frames: ReadonlyArray<Frame>,
    read: (db: Surreal["Service"]) => Stream.Stream<A, unknown, Scope.Scope | Capability.Streaming>,
    after?: (server: FakeServer) => void,
) => {
    const server: FakeServer = fakeServer({ version: "surrealdb-3.3.4" });
    return run(
        Effect.provide(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const seen: Array<A> = [];
                const reader = yield* Effect.forkScoped(
                    Effect.exit(
                        Stream.runForEach(read(db), (each) => Effect.sync(() => seen.push(each))),
                    ),
                );
                yield* settle;
                const [request] = server.pending("query_stream");
                if (request === undefined) throw new Error("no streamed query was sent");
                for (const frame of frames) server.frame(request, frame);
                yield* settle;
                after?.(server);
                yield* settle;
                const done = reader.pollUnsafe();
                yield* Fiber.interrupt(reader);
                const exit: Exit.Exit<unknown, unknown> | undefined =
                    done === undefined ? undefined : Exit.isSuccess(done) ? done.value : done;
                return { seen, exit };
            }),
            Surreal.layerWebSocket(url, {
                reconnect: Schedule.recurs(0),
                transport: { dial: server.dial },
            }),
        ),
    );
};

const tagOf = (exit: Exit.Exit<unknown, unknown> | undefined): string => {
    if (exit === undefined) return "pending";
    if (Exit.isSuccess(exit)) return "success";
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" ? String(Reflect.get(Object(found.value), "_tag")) : "defect";
};

describe("streamed query results (2.x unit/streaming/results.test.ts)", () => {
    test("collected results are the results the statements produced", async () => {
        const { seen, exit } = await streamed(twoStatements(), (db) =>
            db.queryStatements("IRRELEVANT"),
        );
        expect(tagOf(exit)).toBe("success");
        expect(seen.map((statement) => statement.value)).toEqual([
            [{ n: 1 }, { n: 2 }, { n: 3 }],
            42,
        ]);
    });

    test("collecting specific statements picks them out of the stream", async () => {
        const { seen } = await streamed(twoStatements(), (db) => db.queryStatements("IRRELEVANT"));
        const picked = seen.filter((statement) => statement.index === 1);
        expect(picked.map((statement) => statement.value)).toEqual([42]);
    });

    test("a failed statement rejects the collected results", async () => {
        const { seen, exit } = await streamed(failingStatement(), (db) =>
            db.queryStatements("IRRELEVANT"),
        );
        expect(seen).toEqual([]);
        expect(tagOf(exit)).toBe("SurrealThrownError");
        const found = exit === undefined ? undefined : Exit.findErrorOption(exit);
        expect(found?._tag === "Some" ? Reflect.get(Object(found.value), "message") : "").toContain(
            "nope",
        );
    });

    test("responses report the failure and drop the rows it retracted", async () => {
        // The chunks: the failure of the first statement is a chunk of its own, and the row it
        // retracted is not part of what the statement answered; the second answers as before.
        const { seen, exit } = await streamed(failingStatement(), (db) =>
            db.queryStream("IRRELEVANT"),
        );
        expect(tagOf(exit)).toBe("success");
        const failed = seen.find((chunk) => chunk.kind === "failed");
        expect(failed).toMatchObject({ kind: "failed", statement: 0 });
        expect(seen.filter((chunk) => chunk.statement === 1 && chunk.kind === "single")).toEqual([
            expect.objectContaining({ value: 7 }),
        ]);
    });

    test("streamed frames arrive per value and are closed per statement", async () => {
        const { seen } = await streamed(twoStatements(), (db) => db.queryStream("IRRELEVANT"));
        expect(seen.map((chunk) => `${chunk.kind}:${chunk.statement}`)).toEqual([
            "rows:0",
            "rows:0",
            "finished:0",
            // A single value and its finished frame are one chunk, which closes the statement.
            "single:1",
        ]);
    });

    test("a failed statement is an error frame after the values it retracts", async () => {
        const { seen } = await streamed(failingStatement(), (db) => db.queryStream("IRRELEVANT"));
        expect(seen.map((chunk) => `${chunk.kind}:${chunk.statement}`)).toEqual([
            "rows:0",
            "failed:0",
            "single:1",
        ]);
    });

    test("collecting a statement does not rewrite the chunks it was built from", async () => {
        const chunks: Array<unknown> = [];
        const { seen } = await streamed(twoStatements(), (db) => db.queryStatements("IRRELEVANT"));
        const again = await streamed(twoStatements(), (db) => db.queryStream("IRRELEVANT"));
        for (const chunk of again.seen) chunks.push(chunk.kind === "rows" ? chunk.rows.length : 0);
        expect(seen[0]?.value).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
        // Each rows chunk still holds the rows of its own frame, not a growing accumulator.
        expect(chunks).toEqual([2, 1, 0, 0]);
    });

    test("a stream which was stopped rather than answered rejects", async () => {
        const { exit } = await streamed(
            [
                { stream: "begin", statements: 1 },
                { stream: "rows", index: 0, values: [{ n: 1 }] },
                {
                    stream: "end",
                    results: 0,
                    time: "1ms",
                    error: { code: -32005, message: "The query was cancelled", kind: "Query" },
                },
            ],
            (db) => db.queryStatements("IRRELEVANT"),
        );
        expect(exit !== undefined && Exit.isFailure(exit)).toBe(true);
    });

    test("a truncated stream rejects rather than returning a prefix", async () => {
        const { seen, exit } = await streamed(
            [
                { stream: "begin", statements: 1 },
                { stream: "rows", index: 0, values: [{ n: 1 }] },
                { stream: "finished", index: 0, time: "1ms", type: "other", single: false },
            ],
            (db) => db.queryStatements("IRRELEVANT"),
            // The socket is lost before the stream's end.
            (server) => server.sockets[0]?.emit("close", { code: 1006 }),
        );
        // The statement that finished is given; the stream that never ended fails, and gives
        // no prefix as its whole answer.
        expect(seen.map((statement) => statement.value)).toEqual([[{ n: 1 }]]);
        expect(exit === undefined ? "pending" : tagOf(exit)).toBe("SurrealCallTerminatedError");
    });
});

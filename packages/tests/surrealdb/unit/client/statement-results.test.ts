/**
 * Ruling 6 of the second review: the statements of a streamed query, each once it is final, as
 * 2.2.2's `Query#statements()` and `StatementStream` (`sdk/src/utils/stream-views.ts`). The fold
 * is pure over the chunks, so example tests of it, over chunks as the WebSocket transport gives
 * them.
 */
import { describe, expect, test } from "bun:test";
import { Duration } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";
import { SurrealThrownError } from "../../../../sdk/src/errors.ts";
import { statementsOf } from "../../../../sdk/src/StatementResult.ts";
import type { StreamChunk } from "../../../../sdk/src/transport/Transport.ts";

const fold = (chunks: ReadonlyArray<StreamChunk>) =>
    Effect.runPromiseExit(Stream.runCollect(statementsOf(Stream.fromIterable(chunks))));

const results = async (chunks: ReadonlyArray<StreamChunk>) => {
    const exit = await fold(chunks);
    if (!Exit.isSuccess(exit)) throw new Error("the fold failed");
    return exit.value;
};

const counts = { recordsReceived: -1, bytesReceived: -1, recordsScanned: -1, bytesScanned: -1 };

describe("the statements of a streamed query, each once it is final (ruling 6)", () => {
    test("a statement's rows, from every batch, come whole when it finishes, with its stats", async () => {
        const got = await results([
            { kind: "rows", statement: 0, batch: 0, rows: [1, 2] },
            { kind: "rows", statement: 0, batch: 1, rows: [3] },
            { kind: "finished", statement: 0, batch: 2, time: "1.5ms", type: "other" },
        ]);
        expect(got).toEqual([
            {
                index: 0,
                value: [1, 2, 3],
                stats: { ...counts, duration: Duration.parseFloat("1.5ms") },
                type: "other",
                single: false,
            },
        ]);
    });

    test("a statement of one value is single, and its kind is read as 2.2.2 read it", async () => {
        const got = await results([
            { kind: "single", statement: 0, batch: 0, value: 3, time: "2µs" },
            { kind: "single", statement: 1, batch: 0, value: "u", type: "live" },
            { kind: "single", statement: 2, batch: 0, value: null, type: "kill" },
            { kind: "finished", statement: 3, batch: 0, type: "anything" },
        ]);
        expect(got.map((statement) => [statement.index, statement.single, statement.type])).toEqual(
            [
                [0, true, "other"],
                [1, true, "live"],
                [2, true, "kill"],
                [3, false, "other"],
            ],
        );
        expect(got[0]?.value).toBe(3);
        expect(got[3]?.value).toEqual([]);
        // A transport that gives no time, as an embedded engine, gives no stats.
        expect(got[1]?.stats).toBeUndefined();
    });

    test("statements come in the order they finish, each with its own rows", async () => {
        const got = await results([
            { kind: "rows", statement: 0, batch: 0, rows: ["a"] },
            { kind: "rows", statement: 1, batch: 0, rows: ["b"] },
            { kind: "finished", statement: 1, batch: 1 },
            { kind: "rows", statement: 0, batch: 1, rows: ["c"] },
            { kind: "finished", statement: 0, batch: 2 },
        ]);
        expect(got.map((statement) => [statement.index, statement.value])).toEqual([
            [1, ["b"]],
            [0, ["a", "c"]],
        ]);
    });

    test("a failed statement fails the stream with its error, after the statements before it", async () => {
        const seen: Array<number> = [];
        const error = new SurrealThrownError({
            code: -32000,
            message: "no",
            details: undefined,
            statement: 1,
        });
        const exit = await Effect.runPromiseExit(
            Stream.runCollect(
                Stream.tap(
                    statementsOf(
                        Stream.fromIterable<StreamChunk>([
                            { kind: "single", statement: 0, batch: 0, value: 1 },
                            { kind: "rows", statement: 1, batch: 0, rows: [9] },
                            { kind: "failed", statement: 1, batch: 1, error },
                            { kind: "single", statement: 2, batch: 0, value: 3 },
                        ]),
                    ),
                    (statement) => Effect.sync(() => seen.push(statement.index)),
                ),
            ),
        );
        expect(seen).toEqual([0]);
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" && found.value).toBe(error);
    });

    test("each run of the stream holds its own rows", async () => {
        const once = statementsOf(
            Stream.fromIterable<StreamChunk>([
                { kind: "rows", statement: 0, batch: 0, rows: [1] },
                { kind: "finished", statement: 0, batch: 1 },
            ]),
        );
        const first = await Effect.runPromise(Stream.runCollect(once));
        const second = await Effect.runPromise(Stream.runCollect(once));
        expect(second).toEqual(first);
        expect(second[0]?.value).toEqual([1]);
    });
});

/** 2.2.2's `statements()` cases (`unit/streaming/views.test.ts`), each by its name. */
describe("statements() (2.x unit/streaming/views.test.ts)", () => {
    const rows = (statement: number, ...values: Array<unknown>): StreamChunk => ({
        kind: "rows",
        statement,
        batch: 0,
        rows: values,
    });
    const last = (statement: number): StreamChunk => ({ kind: "finished", statement, batch: 1 });
    const single = (statement: number, value: unknown): StreamChunk => ({
        kind: "single",
        statement,
        batch: 0,
        value,
    });

    test("yields each statement whole, once it is final", async () => {
        const got = await results([rows(0, 1, 2), rows(0, 3), last(0), single(1, "one"), last(2)]);
        expect(got.map((statement) => statement.index)).toEqual([0, 1, 2]);
        expect(got.map((statement) => statement.value)).toEqual([[1, 2, 3], "one", []]);
        expect(got.map((statement) => statement.single)).toEqual([false, true, false]);
        expect(got.map((statement) => statement.type)).toEqual(["other", "other", "other"]);
    });

    test("holds a statement back until it has finished", async () => {
        const got = await results([rows(0, 1), rows(1, "x"), last(1), last(0)]);
        expect(got.map((statement) => statement.index)).toEqual([1, 0]);
        expect(got.map((statement) => statement.value)).toEqual([["x"], [1]]);
    });

    test("a statement which is NONE is a statement, with its index, and no value", async () => {
        const got = await results([single(0, undefined), single(1, 2)]);
        expect(got.map((statement) => [statement.index, statement.value])).toEqual([
            [0, undefined],
            [1, 2],
        ]);
    });

    test("a statement too large to spread into one call is held whole", async () => {
        const big = Array.from({ length: 1_200_000 }, (_, index) => index);
        const huge: StreamChunk = { kind: "rows", statement: 0, batch: 0, rows: big };
        const [statement] = await results([huge, last(0)]);
        expect(Array.isArray(statement?.value) && statement.value.length).toBe(1_200_000);
    });
});

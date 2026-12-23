/**
 * Ported from `packages/tests/surrealdb/unit/streaming/trace.test.ts` of 2.2.2, its case of an
 * embedded engine's frames, by its 2.x name. 2.2.2 kept each frame's `trace` on the chunk it gave
 * (`engine/stream.ts`, `engine/rpc.ts:589`); 3.0's one reader of `query_stream` frames, `chunker`
 * in `node/src-ts/embedded/engine.ts`, which the WebAssembly engine imports too, keeps it as the
 * WebSocket transport does, so that the client reads it into each chunk's `trace`. On the addon's
 * engine, and on the 2.x case's own frames handed to the same reader by a scripted engine.
 */
import { describe, expect, test } from "bun:test";
import { RecordId } from "@surrealdb/effect";
import { CborCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import { layer, type NativeEngine } from "../../../../node/src-ts/embedded/engine.ts";
import { streamed } from "./streamed.ts";

const codec = new CborCodec({});
const post1 = new RecordId("post", 1);
const tobie = new RecordId("person", "tobie");

/** An engine whose every streamed query sends these frames, in order, and nothing else. */
const scripted = (frames: ReadonlyArray<Readonly<Record<string, unknown>>>) => {
    const native: NativeEngine = {
        version: "surrealdb-4.0.0",
        execute: () => Effect.succeed(codec.encode(null)),
        queryStream: () =>
            Effect.sync(() => {
                const left = [...frames];
                return {
                    next: Effect.sync(() => {
                        const frame = left.shift();
                        return frame === undefined ? null : codec.encode(frame);
                    }),
                    close: Effect.void,
                };
            }),
        notification: Effect.never,
        import: () => Effect.void,
        export: () => Effect.succeed(""),
    };
    return layer(() => Effect.succeed(native));
};

describe("trace on streamed frames (2.x unit/streaming/trace.test.ts)", () => {
    test("an embedded engine's frames carry it the same way", async () => {
        const chunks = await streamed(
            scripted([
                { stream: "begin", statements: 2 },
                {
                    stream: "rows",
                    index: 0,
                    values: [1],
                    trace: { links: [[post1, "author", tobie]] },
                },
                {
                    stream: "finished",
                    index: 0,
                    time: "1ms",
                    single: false,
                    trace: { partial: true },
                },
                { stream: "value", index: 1, value: 2, trace: { variables: { a: 1 } } },
                {
                    stream: "finished",
                    index: 1,
                    time: "1ms",
                    single: true,
                    trace: { variables: { b: 2 } },
                },
                { stream: "end", results: 2, time: "2ms" },
            ]),
            "SELECT * FROM post; RETURN 2",
        );
        expect(chunks.map((chunk) => chunk.kind)).toEqual(["rows", "finished", "single"]);
        expect(chunks[0]?.kind === "rows" && chunks[0].trace?.links).toEqual([
            { record: post1, field: "author", target: tobie },
        ]);
        expect(chunks[1]?.kind === "finished" && chunks[1].trace).toEqual({ partial: true });
        // The held value's trace and its finished frame's are one chunk's, in that order.
        expect(chunks[2]?.kind === "single" && chunks[2].trace?.variables).toEqual({ a: 1, b: 2 });
    });
});

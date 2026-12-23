/**
 * `chunksOfAnswer` (`answers.ts`): a buffered answer as the chunks of a stream, what a stream the
 * server refused to stream is answered with, as 2.2.2's buffered protocol gave a stream its chunks.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { chunksOfAnswer } from "../../../../sdk/src/answers.ts";

describe("chunksOfAnswer", () => {
    test("a list is a batch and its end, a value is single, an empty list is an end, a failure is failed", async () => {
        const chunks = await Effect.runPromise(
            chunksOfAnswer([
                { status: "OK", time: "1ms", type: "other", result: [{ n: 1 }, { n: 2 }] },
                { status: "OK", time: "2ms", type: "live", result: "u" },
                { status: "OK", time: "1ms", result: [] },
                { status: "ERR", time: "1ms", result: "no", kind: "Thrown" },
            ]),
        );
        expect(chunks.map((chunk) => `${chunk.kind}:${chunk.statement}`)).toEqual([
            "rows:0",
            "finished:0",
            "single:1",
            "finished:2",
            "failed:3",
        ]);
        expect(chunks[0]).toEqual({
            kind: "rows",
            statement: 0,
            batch: 0,
            rows: [{ n: 1 }, { n: 2 }],
        });
        expect(chunks[1]).toEqual({
            kind: "finished",
            statement: 0,
            batch: 1,
            time: "1ms",
            type: "other",
        });
        expect(chunks[2]).toEqual({
            kind: "single",
            statement: 1,
            batch: 0,
            value: "u",
            time: "2ms",
            type: "live",
        });
        expect(chunks[4]).toMatchObject({ error: { _tag: "SurrealThrownError", statement: 3 } });
    });

    test("an answer that is not one entry per statement fails as unexpected", async () => {
        const exit = await Effect.runPromiseExit(chunksOfAnswer({ not: "a list" }));
        expect(exit._tag).toBe("Failure");
    });
});

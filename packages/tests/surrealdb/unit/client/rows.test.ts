/**
 * The rows of a chunk of a streamed `query` (N12): a statement whose result is `NONE` gives no
 * row, as in 2.2.2, so `LET $n = 1; SELECT …` gives exactly the select's rows. `NULL`, an empty
 * list and a list that holds `NONE` are as before.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { rowsOfChunk } from "../../../../sdk/src/Route.ts";
import type { StreamChunk } from "../../../../sdk/src/transport/Transport.ts";

const single = (value: unknown): StreamChunk => ({ kind: "single", statement: 0, batch: 0, value });
const rowsOf = (chunks: ReadonlyArray<StreamChunk>) =>
    Effect.runPromise(
        Stream.runCollect(Stream.flatMap(Stream.fromIterable(chunks), rowsOfChunk)),
    ).then((rows) => Array.from(rows));

describe("rowsOfChunk", () => {
    test("NONE is no row; NULL, [] and [NONE] are as they were", async () => {
        expect(await rowsOf([single(undefined)])).toStrictEqual([]);
        expect(await rowsOf([single(null)])).toStrictEqual([null]);
        expect(await rowsOf([single([])])).toStrictEqual([]);
        expect(await rowsOf([single([undefined])])).toStrictEqual([undefined]);
    });

    test("a LET before a SELECT adds no row", async () => {
        const rows = await rowsOf([
            single(undefined),
            { kind: "finished", statement: 0, batch: 0 },
            { kind: "rows", statement: 1, batch: 0, rows: [1, 2] },
            { kind: "finished", statement: 1, batch: 1 },
        ]);
        expect(rows).toStrictEqual([1, 2]);
    });
});

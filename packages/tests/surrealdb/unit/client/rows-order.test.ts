/**
 * `rowsInOrder` (`Route.ts`), 2.2.2's statement order of `rows()`, as a property of pure code:
 * however the server interleaves the batches of the statements, and whichever statement it ends
 * first, the rows come out as the buffered answer flattens them, statement by statement.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import fc from "fast-check";
import { rowsInOrder } from "../../../../sdk/src/Route.ts";
import type { StreamChunk } from "../../../../sdk/src/transport/Transport.ts";

/** Statements of rows, each a list of batches of numbers. */
const statements = fc.array(fc.array(fc.array(fc.integer(), { maxLength: 3 }), { maxLength: 3 }), {
    minLength: 1,
    maxLength: 4,
});

/** The chunks of `query`, its batches interleaved by `order`, each statement ending after its last. */
const chunksOf = (
    query: ReadonlyArray<ReadonlyArray<ReadonlyArray<number>>>,
    order: ReadonlyArray<number>,
): ReadonlyArray<StreamChunk> => {
    const pending: Array<Array<ReadonlyArray<number>> | undefined> = query.map((batches) => [
        ...batches,
    ]);
    const chunks: Array<StreamChunk> = [];
    const batch = query.map(() => 0);
    let pick = 0;
    while (pending.some((batches) => batches !== undefined)) {
        const open = pending.flatMap((batches, index) => (batches === undefined ? [] : [index]));
        const statement = open[(order[pick] ?? 0) % open.length] ?? 0;
        pick += 1;
        const next = pending[statement]?.shift();
        if (next === undefined) {
            chunks.push({ kind: "finished", statement, batch: batch[statement] ?? 0 });
            pending[statement] = undefined;
        } else {
            chunks.push({ kind: "rows", statement, batch: batch[statement] ?? 0, rows: next });
            batch[statement] = (batch[statement] ?? 0) + 1;
        }
    }
    return chunks;
};

describe("rowsInOrder", () => {
    test("gives the rows statement by statement, however the server interleaves them", () => {
        fc.assert(
            fc.property(statements, fc.array(fc.nat(), { maxLength: 40 }), (query, order) => {
                const rows = Array.from(
                    Effect.runSync(
                        Stream.runCollect(rowsInOrder(Stream.fromIterable(chunksOf(query, order)))),
                    ),
                );
                expect(rows).toEqual(query.flat(2));
            }),
        );
    });
});

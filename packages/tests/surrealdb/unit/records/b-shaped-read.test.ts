/**
 * What a shaped block reads back that the ported shaped tests left unasserted: the sign of an
 * `f16` too small to be normal, which is held in a slot of its own and decoded apart from the
 * normal values.
 */
import { describe, expect, test } from "bun:test";
import {
    BlockReader,
    deriveShape,
    F16,
    ShapedBlock,
    ShapedCodec,
    writeBlock,
} from "@surrealdb/sqon";

const codec = new ShapedCodec();

function roundtrip(rows: unknown[]): unknown[] {
    const shape = deriveShape(rows);
    if (!shape) throw new Error("no shape was derived");
    const block = writeBlock(shape, rows, (value) => codec.encode(value));
    return new BlockReader().read(new ShapedBlock(block), codec.dynamic);
}

describe("a shaped block's f16 column", () => {
    test("a negative f16 below the normal range keeps its sign", () => {
        const smallest = 2 ** -24;
        const read = roundtrip([{ h: new F16(-smallest) }, { h: new F16(smallest) }]);
        const values = read.map((row) => {
            const h = row && typeof row === "object" && "h" in row ? row.h : undefined;
            return h instanceof F16 ? h.value : h;
        });
        expect(values).toEqual([-smallest, smallest]);
    });
});

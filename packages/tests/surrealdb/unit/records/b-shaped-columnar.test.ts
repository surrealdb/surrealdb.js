/**
 * What the ported columnar tests left unasserted: an array column whose rows hold only empty
 * arrays settles on no element kind, so the columnar writer keeps it as one dynamic item, the
 * same bytes as the row writer, and reads it back as the empty arrays it was given.
 */

import { describe, expect, test } from "bun:test";
import {
    BlockReader,
    Columns,
    deriveShape,
    Kind,
    ShapedBlock,
    ShapedCodec,
    writeBlock,
} from "@surrealdb/sqon";
import { sameBytes } from "../../runtime/suites/bytes.ts";

const codec = new ShapedCodec();
const encode = (value: unknown) => codec.encode(value);

describe("a columnar block's array column", () => {
    test("rows of only empty arrays are one dynamic column, as the row writer writes them", () => {
        const rows = [{ tags: [] }, { tags: [] }];
        const columns = Columns.collect(rows);
        const shape = deriveShape(rows);
        if (!columns || !shape) throw new Error("no shape was derived");
        expect(columns.shape.columns.find((c) => c.name === "tags")?.kind).toBe(Kind.Dynamic);

        const viaColumn = columns.write(encode);
        const viaRow = writeBlock(shape, rows, encode);
        expect(sameBytes(viaColumn, viaRow)).toBe(true);
        expect(new BlockReader().read(new ShapedBlock(viaColumn), codec.dynamic)).toEqual(rows);
    });
});

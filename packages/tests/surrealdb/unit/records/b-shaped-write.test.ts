/**
 * A block is written in a shape, and a row in a state the shape's flags do not allow is refused
 * rather than written as the state the one presence bit does allow: a column that may be null
 * but never absent does not take a row without the key as a null.
 */
import { describe, expect, test } from "bun:test";
import { deriveShape, MAY_BE_NULL, ShapedCodec, writeBlock } from "@surrealdb/sqon";

const codec = new ShapedCodec();

describe("a shaped block's presence", () => {
    test("a row without a key its column may only leave null is refused", () => {
        const shape = deriveShape([{ a: 1 }, { a: null }]);
        if (!shape) throw new Error("no shape was derived");
        expect(shape.columns.find((c) => c.name === "a")?.flags).toBe(MAY_BE_NULL);
        expect(() =>
            writeBlock(shape, [{ a: null }], (value) => codec.encode(value)),
        ).not.toThrow();
        expect(() => writeBlock(shape, [{}], (value) => codec.encode(value))).toThrow();
    });
});

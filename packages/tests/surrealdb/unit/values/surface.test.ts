/**
 * What the exports of `@surrealdb/sqon` that no other test reaches do when they run.
 *
 * `typecheck/values/surface.ts` pins every export's name and the shape of each type a caller
 * fills in. A type cannot say what a limit is, what bytes a block starts with or what a stub
 * throws, so those are examples here, each at the edge it names.
 */
import { describe, expect, test } from "bun:test";
import {
    BLOCK_THRESHOLD,
    BlockReader,
    CborCodec,
    Columns,
    DateTime,
    Decimal,
    Duration,
    decodeRow,
    deriveShape,
    F32,
    FlatBufferCodec,
    InvalidRegexError,
    Kind,
    kindOf,
    MAX_COLUMNS,
    MAX_DEPTH,
    MAX_FIXED,
    MAX_SHAPES,
    RecordId,
    Regex,
    SHAPED_TAG,
    SHAPED_VERSION,
    Shape,
    ShapedBlock,
    ShapedCodec,
    ShapedFrameError,
    SqonError,
    toSurqlString,
    toSurrealqlString,
    U8,
    Uuid,
    writeRow,
} from "@surrealdb/sqon";
import { ByteWriter } from "../../../../sqon/src/codec/shaped/reader.ts";
import { blockContents, shapeMessage } from "./sqon/codecs/__helpers__/shaped.ts";
import { defined } from "./sqon/narrow.ts";

const cbor = new CborCodec({ version: 2 });

/** Rows whose keys are long enough that a block is smaller than the same rows as CBOR */
const rows = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
        aKeyLongEnoughThatABlockIsWorthIt: i,
        anotherKeyLongEnoughToRepeat: `row ${i}`,
    }));

/** One row with `count` keys */
const wide = (count: number) => [
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, i])),
];

/** One row whose objects nest `depth` deep below it */
const deep = (depth: number) => {
    let value: unknown = { x: 1 };
    for (let i = 0; i < depth; i++) value = { x: value };
    return [value];
};

describe("FlatBufferCodec", () => {
    test("is a stub: encoding and decoding throw a SqonError and write nothing", () => {
        const codec = new FlatBufferCodec({});
        expect(() => codec.encode({ a: 1 })).toThrow(SqonError);
        expect(() => codec.decode(new Uint8Array([0xa0]))).toThrow(SqonError);
        expect(() => FlatBufferCodec.DEFAULT.encode(1)).toThrow(SqonError);
    });
});

describe("Regex", () => {
    test("is made from the text of its pattern, or another regex, and nothing else", () => {
        expect(new Regex("a+").pattern).toBe("a+");
        expect(new Regex(new Regex("b")).pattern).toBe("b");
        // @ts-expect-error a pattern is text; the guard is for a caller with no types
        expect(() => new Regex(1)).toThrow(InvalidRegexError);
    });
});

describe("toSurrealqlString", () => {
    test("is toSurqlString under its longer name", () => {
        expect(toSurrealqlString).toBe(toSurqlString);
    });
});

describe("kindOf", () => {
    test("names the kind a column of each value would hold", () => {
        // Comparing a kind only to its own enum would miss a changed wire number.
        expect(Kind.Bool).toBe(0x01);
        const cases: ReadonlyArray<readonly [unknown, Kind]> = [
            [true, Kind.Bool],
            [1, Kind.Int],
            [1n, Kind.Int],
            [1.5, Kind.Float],
            // An int column would lose the sign that is the whole of -0
            [-0, Kind.Float],
            // Past an i64 a number is a float on the wire, and a bigint is refused there
            [2 ** 63, Kind.Float],
            [2n ** 63n, Kind.Dynamic],
            ["text", Kind.String],
            // Text the wire cannot carry goes as one CBOR item, which the wire check refuses
            ["\ud800", Kind.Dynamic],
            [new U8(1), Kind.U8],
            [new F32(1.5), Kind.F32],
        ];
        for (const [value, kind] of cases) expect([value, kindOf(value)]).toEqual([value, kind]);
    });

    test("agrees with the kind of the column a shape gives the same value", () => {
        const values = [
            true,
            1,
            1.5,
            "text",
            new U8(1),
            new Uuid("d2f72714-a387-487a-8eae-451330796ff4"),
        ];
        for (const value of values) {
            const column = defined(deriveShape([{ v: value }])).columns[0];
            expect(defined(column).kind).toBe(kindOf(value));
        }
    });

    test("is not asked about null or undefined, which are a column's states", () => {
        const shape = defined(deriveShape([{ v: 1 }, { v: null }, { v: undefined }]));
        expect(defined(shape.columns[0]).kind).toBe(Kind.Int);
    });
});

describe("writeRow and decodeRow", () => {
    test("write one row in its shape and read it back, with the bytes it took", () => {
        const row = {
            at: new DateTime([1_700_000_000n, 5n]),
            dec: new Decimal("1.25"),
            dur: new Duration([90n, 0n]),
            id: new RecordId("person", 1),
            n: 7,
            s: "hi",
        };
        const shape = defined(deriveShape([row]));
        const out = new ByteWriter();
        writeRow(out, shape, row, (value) => cbor.encode(value));

        const [read, length] = decodeRow(shape, out.bytes, (bytes) => cbor.decode(bytes));
        expect(read).toEqual(row);
        expect(length).toBe(out.bytes.length);
    });
});

describe("the limits of a shape", () => {
    test(`a row of MAX_COLUMNS (${MAX_COLUMNS}) keys has a shape; one more key has none`, () => {
        expect(Columns.collect(wide(MAX_COLUMNS))).toBeDefined();
        expect(deriveShape(wide(MAX_COLUMNS))).toBeDefined();
        expect(Columns.collect(wide(MAX_COLUMNS + 1))).toBeUndefined();
        expect(deriveShape(wide(MAX_COLUMNS + 1))).toBeUndefined();
    });

    test(`objects nested below MAX_DEPTH (${MAX_DEPTH}) have a shape; at it, none`, () => {
        expect(Columns.collect(deep(MAX_DEPTH - 1))).toBeDefined();
        expect(deriveShape(deep(MAX_DEPTH - 1))).toBeDefined();
        expect(Columns.collect(deep(MAX_DEPTH))).toBeUndefined();
        expect(deriveShape(deep(MAX_DEPTH))).toBeUndefined();
    });

    test(`a fixed region of MAX_FIXED (${MAX_FIXED}) bytes is read; one byte more is refused`, () => {
        expect(Shape.of({ fixedSize: MAX_FIXED }).fixedSize).toBe(MAX_FIXED);
        expect(() => Shape.of({ fixedSize: MAX_FIXED + 1 })).toThrow(ShapedFrameError);
    });

    test(`one scope holds MAX_SHAPES (${MAX_SHAPES}) shapes, and refuses a new one past them`, () => {
        const scope = new BlockReader();
        const announce = (ids: ReadonlyArray<number>) =>
            scope.read(
                new ShapedBlock(blockContents(...ids.map((id) => shapeMessage(id, {})))),
                (bytes) => cbor.decode(bytes),
            );

        announce(Array.from({ length: MAX_SHAPES }, (_, id) => id));
        // A shape announced again under an id the scope holds is not a new one
        expect(() => announce([0])).not.toThrow();
        expect(() => announce([MAX_SHAPES])).toThrow(ShapedFrameError);

        // A scope that is reset holds none again
        scope.reset();
        expect(() => announce([MAX_SHAPES])).not.toThrow();
    });
});

describe("a block on the wire", () => {
    test(`is written for BLOCK_THRESHOLD (${BLOCK_THRESHOLD}) rows or more, not for fewer`, () => {
        const codec = new ShapedCodec({});
        expect(codec.block(rows(BLOCK_THRESHOLD - 1))).toBeUndefined();
        expect(codec.block(rows(BLOCK_THRESHOLD))).toBeDefined();
    });

    test(`is CBOR tag SHAPED_TAG (${SHAPED_TAG}) around bytes that start with SHAPED_VERSION (${SHAPED_VERSION})`, () => {
        const block = defined(new ShapedCodec({}).block(rows(BLOCK_THRESHOLD)));
        // Tag 57 takes one byte after 0xd8; the byte string's head is 0x5a and four of length
        expect(block[0]).toBe(0xd8);
        expect(block[1]).toBe(SHAPED_TAG);
        expect(block[2]).toBe(0x5a);
        expect(block[7]).toBe(SHAPED_VERSION);

        const decoded = new ShapedCodec({}).decode(block);
        expect(decoded).toBeInstanceOf(ShapedBlock);
    });

    test("a block of a version other than SHAPED_VERSION is refused", () => {
        const contents = blockContents(shapeMessage(0, {}));
        contents[0] = SHAPED_VERSION + 1;
        expect(() =>
            new BlockReader().read(new ShapedBlock(contents), (bytes) => cbor.decode(bytes)),
        ).toThrow(ShapedFrameError);
    });
});

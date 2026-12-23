import { describe, expect, test } from "bun:test";
import {
    BlockReader,
    BoundIncluded,
    CborCodec,
    Columns,
    Decimal,
    deriveShape,
    F16,
    F32,
    Float,
    GeometryPoint,
    InvalidNumberError,
    JsonCodec,
    jsonify,
    Range,
    RecordId,
    ShapedBlock,
    ShapedCodec,
    toSurqlString,
    WireValueError,
    writeBlock,
} from "@surrealdb/effect";
import fc from "fast-check";
import { defined, field, instance, items } from "./sqon/narrow.ts";

const exact = (value: unknown) => instance(value, Float).value;

describe("a float of integral value", () => {
    test("SurrealQL retains kind, plain JSON has only the number", () => {
        expect(toSurqlString(new Float(2))).toBe("2f");
        expect(toSurqlString(new Float(-0))).toBe("-0f");
        expect(jsonify(new Float(2))).toBe(2);
        expect(() => JsonCodec.DEFAULT.encode(new Float(2))).toThrow(WireValueError);
        expect(new Float(2).equals(2)).toBe(false);
        expect(new Float(0).equals(new Float(-0))).toBe(false);
        expect(new Float(NaN).equals(new Float(NaN))).toBe(true);
    });

    test("spread and assigned markers never stand in for a Float", () => {
        const original = new Float(2);
        class Celsius extends Float {}
        expect(original).not.toBeInstanceOf(Celsius);
        expect(new Celsius(2)).toBeInstanceOf(Celsius);
        expect(new Celsius(2)).toBeInstanceOf(Float);
        const shaped = new ShapedCodec({ blockThreshold: 1 });
        for (const copy of [{ ...original }, Object.assign({}, original)]) {
            expect(copy).not.toBeInstanceOf(Float);
            expect(() => jsonify(copy)).toThrow(InvalidNumberError);
            expect(() => toSurqlString(copy)).toThrow(InvalidNumberError);
            for (const codec of [new CborCodec({}), new CborCodec({ version: 2 }), shaped]) {
                expect(() => codec.encode({ n: copy })).toThrow(WireValueError);
            }
            const rows = Array.from({ length: 64 }, (_, i) => ({
                repeatedColumnLongEnoughForABlock: i,
                measurement: copy,
            }));
            expect(() => shaped.encode(rows)).toThrow(WireValueError);
        }
    });

    test("derived values use the same number in text, CBOR, row and columnar writers", () => {
        class Converted extends Float {
            override valueOf() {
                return 7;
            }
            override toString() {
                return "9";
            }
        }
        const n = new Converted(2);
        expect(toSurqlString(n)).toBe("2f");
        const codec = new ShapedCodec({ preserveIntegralFloats: true });
        const encode = (value: unknown) => codec.encode(value);
        expect(exact(codec.decode<unknown>(encode(n)))).toBe(2);
        const rows = Array.from({ length: 64 }, () => ({ aRepeatedNameLongEnoughForBlocks: n }));
        const block = instance(codec.decode<unknown>(encode(rows)), ShapedBlock);
        expect(block.contents).toEqual(writeBlock(defined(deriveShape(rows)), rows, encode));
        const [first] = codec.rows(block, new BlockReader());
        expect(exact(field(first, "aRepeatedNameLongEnoughForBlocks"))).toBe(2);
    });

    test("only true opts JavaScript callers into preserving integral floats", () => {
        for (const option of ["false", 1]) {
            const options = Object.fromEntries([["preserveIntegralFloats", option]]);
            const codec = new ShapedCodec(options);
            const n = new Float(2);
            expect(codec.decode<unknown>(codec.encode(n))).toBe(2);
            const rows = Array.from({ length: 64 }, (_, i) => ({
                aRepeatedNameLongEnoughForBlocks: n,
                mixed: i % 2 === 0 ? n : "other",
            }));
            const block = instance(codec.decode<unknown>(codec.encode(rows)), ShapedBlock);
            const [first] = codec.rows(block, new BlockReader());
            expect(first).toEqual({ aRepeatedNameLongEnoughForBlocks: 2, mixed: 2 });
        }
    });

    for (const version of [1, 2] as const) {
        const codec = new CborCodec({ version, preserveIntegralFloats: true });
        const ordinary = new CborCodec({ version });
        const round = (value: unknown) => codec.decode<unknown>(codec.encode(value));

        test(`CBOR ${version}: explicit floats are untagged at every wire width`, () => {
            expect(codec.encode(2)).toEqual(Uint8Array.of(2));
            expect(codec.encode(new Float(2))).toEqual(Uint8Array.of(0xf9, 0x40, 0));
            for (const bytes of [
                [0xf9, 0x40, 0],
                [0xfa, 0x40, 0, 0, 0],
                [0xfb, 0x40, 0, 0, 0, 0, 0, 0, 0],
            ]) {
                const encoded = Uint8Array.from(bytes);
                expect(ordinary.decode<unknown>(encoded)).toBe(2);
                expect(exact(codec.decode<unknown>(encoded))).toBe(2);
            }
            expect(codec.encode(new Float(65536))[0]).toBe(0xfa);
            expect(codec.encode(new Float(16777217))[0]).toBe(0xfb);
            expect(round(2)).toBe(2);
            expect(round(9223372036854775807n)).toBe(9223372036854775807n);
            expect(round(new Decimal("2"))).toEqual(new Decimal("2"));
            expect(round(new RecordId("t", 2))).toEqual(new RecordId("t", 2));
            expect(round(new RecordId("t", -0))).toEqual(new RecordId("t", 0));
            expect(() =>
                codec.decode(Uint8Array.of(0xc8, 0x82, 0x61, 0x74, 0xf9, 0x40, 0)),
            ).toThrow(InvalidNumberError);
        });

        test(`CBOR ${version}: preserve nested values and reject a float key before visitors`, () => {
            expect(ordinary.decode<unknown>(codec.encode(new Float(-0)))).toBe(-0);
            expect(exact(round(new Float(-0)))).toBe(-0);
            expect(exact(round(new Float(0)))).toBe(0);
            const range = instance(
                round(new Range(new BoundIncluded(new Float(3)), undefined)),
                Range,
            );
            expect(exact(instance(range.begin, BoundIncluded).value)).toBe(3);
            const record = instance(round(new RecordId("t", [new Float(4)])), RecordId);
            expect(exact(items(record.id)[0])).toBe(4);
            const visited = new CborCodec({
                version,
                preserveIntegralFloats: true,
                valueDecodeVisitor: (value) => (value instanceof Float ? "float" : value),
            });
            expect(visited.decode<unknown>(codec.encode(new Float(2)))).toBe("float");
            expect(() =>
                visited.decode(Uint8Array.of(0xc8, 0x82, 0x61, 0x74, 0xf9, 0x40, 0)),
            ).toThrow(InvalidNumberError);
        });

        test(`CBOR ${version}: integral floats keep their marker, including inside objects and sets`, () => {
            fc.assert(
                fc.property(
                    fc.oneof(
                        fc.integer(),
                        fc.double(),
                        fc.constantFrom(0, -0, NaN, Infinity, -Infinity, 2 ** 53),
                    ),
                    (n) => {
                        const [value, other] = items(
                            round([{ n: new Float(n) }, new Set([new Float(n)])]),
                        );
                        const result = field(value, "n");
                        const member = instance(other, Set).values().next().value;
                        const ambiguous = Number.isInteger(n);
                        expect(ambiguous ? exact(result) : result).toBe(n);
                        expect(ambiguous ? exact(member) : member).toBe(n);
                    },
                ),
            );
        });

        test(`CBOR ${version}: sized floats keep their dialect and geometry keeps its coordinates`, () => {
            for (const Sized of [F16, F32]) {
                const decoded = round(new Sized(2));
                if (version === 1) expect(exact(decoded)).toBe(2);
                else expect(decoded).toBeInstanceOf(Sized);
            }
            // A point with two floating-point coordinates, both integral.
            expect(
                codec.decode<unknown>(Uint8Array.of(0xd8, 88, 0x82, 0xf9, 0x40, 0, 0xf9, 0, 0)),
            ).toEqual(new GeometryPoint([2, 0]));
        });
    }

    test("row and columnar blocks preserve floats beside ints and dynamic fields", () => {
        const codec = new ShapedCodec({ preserveIntegralFloats: true });
        const rows = Array.from({ length: 64 }, (_, i) => ({
            explicitIntegralFloat: new Float(i),
            ordinaryInteger: i,
            arrayOfFloats: [new Float(i), 1.25],
            mixed: i % 2 === 0 ? new Float(i) : "other",
        }));
        const encode = (value: unknown) => codec.encode(value);
        const rowBytes = writeBlock(defined(deriveShape(rows)), rows, encode);
        expect(defined(Columns.collect(rows)).write(encode)).toEqual(rowBytes);
        const block = instance(codec.decode<unknown>(encode(rows)), ShapedBlock);
        expect(block.contents).toEqual(rowBytes);
        const decoded = codec.rows(block, new BlockReader());
        expect(decoded).toHaveLength(rows.length);
        for (const [index, row] of decoded.entries()) {
            expect(exact(field(row, "explicitIntegralFloat"))).toBe(index);
            expect(field(row, "ordinaryInteger")).toBe(index);
            expect(exact(items(field(row, "arrayOfFloats"))[0])).toBe(index);
            if (index % 2 === 0) expect(exact(field(row, "mixed"))).toBe(index);
        }
        const plain = new ShapedCodec().rows(block, new BlockReader());
        expect(field(plain[1], "explicitIntegralFloat")).toBe(1);
    });
});

/**
 * Ported from 2.x `packages/tests/surrealdb/unit/cbor.test.ts`: the CBOR reader and writer of
 * `@surrealdb/cbor`, which `@surrealdb/sqon` is built on. 2.x compared what each basic type
 * encodes to, and a round trip, with a snapshot file; those values are written out here.
 */
import { describe, expect, test } from "bun:test";
import {
    CborFillMissing,
    CborInvalidMajorError,
    CborPartialDisabled,
    CborRangeError,
    decode,
    encode,
    Gap,
    POW_2_64,
} from "@surrealdb/cbor";

describe("cbor", () => {
    test("encode basic types", () => {
        expect(encode(123)).toEqual(new Uint8Array([24, 123]));
        expect(encode(-123)).toEqual(new Uint8Array([56, 122]));
        expect(encode(123.456)).toEqual(new Uint8Array([251, 64, 94, 221, 47, 26, 159, 190, 119]));
        expect(encode(-123.456)).toEqual(
            new Uint8Array([251, 192, 94, 221, 47, 26, 159, 190, 119]),
        );
        expect(encode(POW_2_64 - 1n)).toEqual(
            new Uint8Array([27, 255, 255, 255, 255, 255, 255, 255, 255]),
        );
        expect(encode(-POW_2_64)).toEqual(
            new Uint8Array([59, 255, 255, 255, 255, 255, 255, 255, 255]),
        );
        expect(encode("Hello \nWorld!")).toEqual(
            new Uint8Array([109, 72, 101, 108, 108, 111, 32, 10, 87, 111, 114, 108, 100, 33]),
        );
        expect(encode(undefined)).toEqual(new Uint8Array([247]));
        expect(encode(null)).toEqual(new Uint8Array([246]));
        expect(encode(true)).toEqual(new Uint8Array([245]));
        expect(encode(false)).toEqual(new Uint8Array([244]));
        expect(encode(new Map([["key", "value"]]))).toEqual(
            new Uint8Array([161, 99, 107, 101, 121, 101, 118, 97, 108, 117, 101]),
        );
        expect(encode({ key: "value" })).toEqual(
            new Uint8Array([161, 99, 107, 101, 121, 101, 118, 97, 108, 117, 101]),
        );
        expect(encode([123, "abc"])).toEqual(new Uint8Array([130, 24, 123, 99, 97, 98, 99]));

        const bytes = new Uint8Array([1, 2, 3]);
        expect(encode(bytes)).toEqual(new Uint8Array([67, 1, 2, 3]));
        expect(encode(bytes.buffer)).toEqual(new Uint8Array([67, 1, 2, 3]));
    });

    test("encode/decode", () => {
        const bytes = new Uint8Array([1, 2, 3]);
        const input = {
            posint: 123,
            negint: -123,
            posflo: 123.456,
            negflo: -123.456,
            posbig: POW_2_64 - 1n,
            negbig: -POW_2_64,
            string: "Hello World!",
            undefined: undefined,
            null: null,
            false: false,
            true: true,
            map: new Map([["key", "value"]]),
            array: [123, "abc"],
            uint8array: bytes,
            arraybuffer: bytes.buffer,
        };

        const encoded = encode(input);
        expect(encoded).toEqual(
            new Uint8Array([
                175, 102, 112, 111, 115, 105, 110, 116, 24, 123, 102, 110, 101, 103, 105, 110, 116,
                56, 122, 102, 112, 111, 115, 102, 108, 111, 251, 64, 94, 221, 47, 26, 159, 190, 119,
                102, 110, 101, 103, 102, 108, 111, 251, 192, 94, 221, 47, 26, 159, 190, 119, 102,
                112, 111, 115, 98, 105, 103, 27, 255, 255, 255, 255, 255, 255, 255, 255, 102, 110,
                101, 103, 98, 105, 103, 59, 255, 255, 255, 255, 255, 255, 255, 255, 102, 115, 116,
                114, 105, 110, 103, 108, 72, 101, 108, 108, 111, 32, 87, 111, 114, 108, 100, 33,
                105, 117, 110, 100, 101, 102, 105, 110, 101, 100, 247, 100, 110, 117, 108, 108, 246,
                101, 102, 97, 108, 115, 101, 244, 100, 116, 114, 117, 101, 245, 99, 109, 97, 112,
                161, 99, 107, 101, 121, 101, 118, 97, 108, 117, 101, 101, 97, 114, 114, 97, 121,
                130, 24, 123, 99, 97, 98, 99, 106, 117, 105, 110, 116, 56, 97, 114, 114, 97, 121,
                67, 1, 2, 3, 107, 97, 114, 114, 97, 121, 98, 117, 102, 102, 101, 114, 67, 1, 2, 3,
            ]),
        );

        const decoded = decode(encoded);
        expect(decoded).toEqual({
            array: [123, "abc"],
            arraybuffer: new Uint8Array([1, 2, 3]).buffer,
            false: false,
            // A Map is written as a map, which reads back as an object
            map: { key: "value" },
            negbig: -POW_2_64,
            negflo: -123.456,
            negint: -123,
            null: null,
            posbig: POW_2_64 - 1n,
            posflo: 123.456,
            posint: 123,
            string: "Hello World!",
            true: true,
            // Bytes read back as an ArrayBuffer, whichever way they were written
            uint8array: new Uint8Array([1, 2, 3]).buffer,
            undefined: undefined,
        });
    });

    describe("infinity", () => {
        test("valid bytes", () => {
            const decoded = decode(
                new Uint8Array([
                    95, // infinite bytes start
                    65, // byte string, len 1
                    1, // Some byte
                    66, // byte string, len 2
                    1, // Some byte
                    2, // Some byte
                    255, // break
                ]),
            );

            expect(decoded).toMatchObject(new Uint8Array([1, 1, 2]).buffer);
        });

        test("invalid bytes, nested infinite bytes", () => {
            const res = new Promise(() =>
                decode(
                    new Uint8Array([
                        95, // infinite bytes start
                        95, // infinite bytes start (not allowed)
                        65, // byte string, len 1
                        1, // Some byte
                        255, // break
                        255, // break
                    ]),
                ),
            );

            expect(res).rejects.toBeInstanceOf(CborRangeError);
        });

        test("invalid bytes, no break", () => {
            const res = new Promise(() =>
                decode(
                    new Uint8Array([
                        95, // infinite bytes start
                        65, // byte string, len 1
                        1, // Some byte
                        // break (255) is missing
                    ]),
                ),
            );

            expect(res).rejects.toBeInstanceOf(CborRangeError);
        });

        test("invalid bytes, invalid major", () => {
            const res = new Promise(() =>
                decode(
                    new Uint8Array([
                        95, // infinite bytes start
                        96, // text string, len 1 (invalid major)
                        1, // Some byte
                        255, // break
                    ]),
                ),
            );

            expect(res).rejects.toBeInstanceOf(CborInvalidMajorError);
        });

        test("valid text", () => {
            const decoded = decode(
                new Uint8Array([
                    127, // infinite text start
                    97, // byte string, len 1
                    97, // letter "a"
                    98, // byte string, len 2
                    98, // letter "b"
                    99, // letter "c"
                    255, // break
                ]),
            );

            expect(decoded).toMatch("abc");
        });

        test("valid array", () => {
            const decoded = decode(
                new Uint8Array([
                    159, // infinite array start
                    97, // byte string, len 1
                    97, // letter "a"
                    98, // byte string, len 2
                    98, // letter "b"
                    99, // letter "c"
                    255, // break
                ]),
            );

            expect(decoded).toMatchObject(["a", "bc"]);
        });

        test("valid map", () => {
            const decoded = decode(
                new Uint8Array([
                    191, // infinite map start
                    97, // byte string, len 1
                    97, // letter "a"
                    98, // byte string, len 2
                    98, // letter "b"
                    99, // letter "c"
                    255, // break
                ]),
            );

            expect(decoded).toMatchObject({ a: "bc" });
        });
    });

    describe("partial", () => {
        test("Fails if not enabled", () => {
            const res = new Promise(() => {
                const gap = new Gap();
                encode({ gap });
            });

            expect(res).rejects.toBeInstanceOf(CborPartialDisabled);
        });

        test("Fails to build if fill for gap is missing", () => {
            const res = new Promise(() => {
                const gap = new Gap();
                const partial = encode({ gap }, { partial: true });
                partial.build([]);
            });

            expect(res).rejects.toBeInstanceOf(CborFillMissing);
        });

        describe("Succeeds if configured correctly", () => {
            const name = new Gap<string>();
            const age = new Gap<number>();
            const enabled = new Gap(true);
            const partial = encode(
                [
                    "CREATE person SET name = $name, age = $age, enabled = $enabled",
                    {
                        name,
                        age,
                        enabled,
                    },
                ],
                { partial: true },
            );

            test("with gaps filled", () => {
                const res = decode(partial.build([name.fill("John"), age.fill(30)]));
                expect(res?.[1]).toStrictEqual({
                    name: "John",
                    age: 30,
                    enabled: true,
                });
            });

            test("with defaults overwritten", () => {
                const res = decode(
                    partial.build([name.fill("John"), age.fill(30), enabled.fill(false)]),
                );

                expect(res?.[1]).toStrictEqual({
                    name: "John",
                    age: 30,
                    enabled: false,
                });
            });
        });
    });
});

/**
 * `CborCodec#decode`, changed from 2.2.2: it refuses what the protocol does not allow, where
 * 2.x read it as another value. These are the refusals no vector of the protocol has: bytes
 * after the item, a map key that is not text, and a simple value the protocol does not name.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec, UnsupportedValueError } from "@surrealdb/sqon";

const bytes = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));

describe("CborCodec#decode refuses what the protocol does not allow", () => {
    const codec = new CborCodec({});

    test("bytes after the item", () => {
        expect(codec.decode<number>(bytes("01"))).toBe(1);
        expect(() => codec.decode(bytes("0102"))).toThrow(UnsupportedValueError);
    });

    test("a map key that is not text", () => {
        expect(codec.decode<{ a: number }>(bytes("a1616102"))).toEqual({ a: 2 });
        expect(() => codec.decode(bytes("a10102"))).toThrow(UnsupportedValueError);
    });

    test("a simple value the protocol does not name", () => {
        expect(codec.decode<boolean>(bytes("f5"))).toBe(true);
        expect(() => codec.decode(bytes("f0"))).toThrow(UnsupportedValueError);
    });
});

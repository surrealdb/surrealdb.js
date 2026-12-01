/**
 * `CborCodec#decode`, changed from 2.2.2: it refuses what the protocol does not allow, where
 * 2.x read it as another value. These are the refusals no vector of the protocol has: bytes
 * after the item, a map key that is not text, a simple value the protocol does not name, and a
 * float anywhere in a timestamp or an interval, where the protocol's vector has it last.
 */
import { describe, expect, test } from "bun:test";
import {
    CborCodec,
    Interval,
    InvalidNumberError,
    Timestamp,
    UnsupportedValueError,
} from "@surrealdb/sqon";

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

    test("a float anywhere in a timestamp or an interval of cbor.2", () => {
        const cbor2 = new CborCodec({ version: 2 });
        // 191([0, 0, 1]) and 190([0, 1]), then each with one element a half float 1.0
        expect(cbor2.decode<Interval>(bytes("d8bf83000001"))).toEqual(new Interval([0, 0, 1]));
        expect(cbor2.decode<Timestamp>(bytes("d8be820001"))).toEqual(new Timestamp([0, 1]));
        for (const hex of [
            "d8bf83f93c000000",
            "d8bf8300f93c0000",
            "d8be82f93c0001",
            "d8be8200f93c00",
        ]) {
            expect(() => cbor2.decode(bytes(hex)), hex).toThrow(InvalidNumberError);
        }
    });
});

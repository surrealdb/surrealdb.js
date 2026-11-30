/**
 * The constants of the shaped block format that `@surrealdb/sqon` exports, kept from 2.2.2. The
 * tests of the codec read each limit through its constant, so a changed value would pass them
 * and still break a block the server writes or reads: each is pinned here to 2.2.2's value.
 */
import { describe, expect, test } from "bun:test";
import {
    BLOCK_THRESHOLD,
    CborCodec,
    DateTime,
    Decimal,
    Duration,
    decodeRow,
    deriveShape,
    Kind,
    kindOf,
    MAX_COLUMNS,
    MAX_DEPTH,
    MAX_FIXED,
    MAX_SHAPES,
    MAY_BE_ABSENT,
    MAY_BE_NULL,
    NO_SLOT,
    RecordId,
    SHAPED_TAG,
    SHAPED_VERSION,
    Uuid,
    writeRow,
} from "@surrealdb/sqon";
import { ByteWriter } from "../../../../sqon/src/codec/shaped/reader.ts";
import { defined } from "../values/sqon/narrow.ts";

describe("the shaped format's constants", () => {
    test("each has the value 2.2.2 gave it", () => {
        expect({
            BLOCK_THRESHOLD,
            MAX_COLUMNS,
            MAX_DEPTH,
            MAX_FIXED,
            MAX_SHAPES,
            MAY_BE_ABSENT,
            MAY_BE_NULL,
            NO_SLOT,
            SHAPED_TAG,
            SHAPED_VERSION,
        }).toEqual({
            BLOCK_THRESHOLD: 32,
            MAX_COLUMNS: 4096,
            MAX_DEPTH: 32,
            MAX_FIXED: 1_048_576,
            MAX_SHAPES: 65_536,
            MAY_BE_ABSENT: 0b01,
            MAY_BE_NULL: 0b10,
            NO_SLOT: 0xffff_ffff,
            SHAPED_TAG: 57,
            SHAPED_VERSION: 1,
        });
    });
});

describe("kindOf", () => {
    test("names the kind of each value class, and of bytes, arrays and objects", () => {
        const cases: ReadonlyArray<readonly [unknown, Kind]> = [
            [new DateTime([1n, 0n]), Kind.Datetime],
            [new Duration("1s"), Kind.Duration],
            [new Uuid("018f2a3e-1c4b-7d2a-9e1f-2b3c4d5e6f70"), Kind.Uuid],
            [new Decimal("1.5"), Kind.Decimal],
            [new RecordId("person", 1), Kind.Record],
            [new Uint8Array([1]), Kind.Bytes],
            [[1, 2], Kind.Array],
            [{ a: 1 }, Kind.Object],
            [new Set([1]), Kind.Dynamic],
        ];
        for (const [value, kind] of cases) expect([value, kindOf(value)]).toEqual([value, kind]);
    });
});

describe("decodeRow", () => {
    const cbor = new CborCodec({ version: 2 });
    const row = { at: new DateTime([1_700_000_000n, 0n]), n: 7 };
    const shape = defined(deriveShape([row]));
    const out = new ByteWriter();
    writeRow(out, shape, row, (value) => cbor.encode(value));

    test("reads a datetime as a native Date with nativeDates", () => {
        const [read] = decodeRow(shape, out.bytes, (bytes) => cbor.decode(bytes), {
            nativeDates: true,
        });
        expect(read).toEqual({ at: new Date(1_700_000_000_000), n: 7 });
    });

    test("runs the visitor it is given over the values it reads", () => {
        const seen: Array<unknown> = [];
        decodeRow(shape, out.bytes, (bytes) => cbor.decode(bytes), {
            visit: (value) => {
                seen.push(value);
                return value;
            },
        });
        expect(seen.some((value) => value instanceof DateTime)).toBe(true);
    });
});

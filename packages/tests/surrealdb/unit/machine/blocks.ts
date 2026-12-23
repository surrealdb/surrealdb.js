/**
 * The bytes of a shaped block of one integer column, as the server writes it, for the tests of
 * the shaped format on the connection. The SDK only reads blocks, so the writer lives with the
 * tests. The layout is that of `doc/design/shaped-frames.md`: a version byte, then messages, each
 * a type, a length and a payload, all inside CBOR tag 57 around a definite-length byte string.
 */
import { Kind, NO_SLOT } from "@surrealdb/sqon";

const u8 = (value: number): Array<number> => [value & 0xff];
const u16 = (value: number): Array<number> => [...u8(value), ...u8(value >>> 8)];
const u32 = (value: number): Array<number> => [...u16(value & 0xffff), ...u16(value >>> 16)];

const message = (type: number, payload: ReadonlyArray<number>): Array<number> => [
    type,
    ...u32(payload.length),
    ...payload,
];

/** The SHAPE message of one column `n` of 64-bit integers, under `id`. */
const shapeOfN = (id: number): Array<number> => {
    const name = [...new TextEncoder().encode("n")];
    const column = [
        ...u16(name.length),
        ...name,
        Kind.Int,
        0,
        0,
        ...u32(NO_SLOT),
        ...u32(0),
        ...u16(0),
        ...u32(0),
        ...u32(NO_SLOT),
    ];
    return message(0x01, [
        ...u32(id),
        0,
        ...u32(0),
        ...u32(8),
        ...u32(0),
        ...u32(NO_SLOT),
        ...u32(1),
        ...column,
    ]);
};

/** The BATCH message of rows of `n`, in the shape announced under `id`. */
const batchOfN = (id: number, values: ReadonlyArray<bigint>): Array<number> => {
    const rows: Array<number> = [];
    for (const value of values) {
        const fixed = new Uint8Array(8);
        new DataView(fixed.buffer).setBigInt64(0, value, true);
        rows.push(...fixed);
    }
    return message(0x02, [...u32(id), ...u32(values.length), ...rows]);
};

/**
 * A block of rows `{ n }`, which announces its shape under id 1 when `announce`, and otherwise
 * names a shape announced before it, in the same scope.
 */
export const numbers = (values: ReadonlyArray<bigint>, announce = true): Uint8Array => {
    const contents = [1, ...(announce ? shapeOfN(1) : []), ...batchOfN(1, values)];
    const length = contents.length;
    return new Uint8Array([
        0xd8,
        0x39,
        0x5a,
        (length >>> 24) & 0xff,
        (length >>> 16) & 0xff,
        (length >>> 8) & 0xff,
        length & 0xff,
        ...contents,
    ]);
};

/**
 * `message` encoded by `encode`, with the item `marker` stands for replaced by `item`, the bytes
 * of one CBOR item. A map counts its entries, not its bytes, so one item is put for another.
 */
export const withItem = (
    encode: (value: unknown) => Uint8Array,
    message: (marker: Uint8Array) => unknown,
    item: Uint8Array,
): Uint8Array => {
    const marker = new Uint8Array(24).fill(0xab);
    const bytes = encode(message(marker));
    // A byte string of 24 bytes is written with the head 0x58 0x18.
    const head = [0x58, 24, ...marker];
    const at = bytes.findIndex((_, index) => head.every((byte, k) => bytes[index + k] === byte));
    if (at < 0) throw new Error("marker not found");
    return new Uint8Array([...bytes.slice(0, at), ...item, ...bytes.slice(at + head.length)]);
};

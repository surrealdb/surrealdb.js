/**
 * Ported from 2.x `packages/tests/surrealdb/unit/sqon/codecs/shaped-columnar.test.ts`, against `@surrealdb/sqon`.
 * A value a decoder returns is checked by `../narrow.ts`, not asserted to a type.
 */
/**
 * The columnar writer, against the row writer it replaces.
 *
 * The row writer stays in the package as the plain statement of what a block is: one row at a
 * time, one decision per value. The columnar one is the fast path, and the only thing which
 * makes it safe to prefer is that it writes the same bytes. So nearly every test here is a
 * differential one — build the same rows both ways and compare the bytes — rather than an
 * assertion about what the columnar writer happens to produce.
 */

import { describe, expect, test } from "bun:test";
import {
    BlockReader,
    ByteReader,
    CborCodec,
    Columns,
    DateTime,
    Decimal,
    Duration,
    deriveShape,
    F16,
    F32,
    I8,
    I16,
    I32,
    InvalidRecordIdError,
    Kind,
    MAY_BE_ABSENT,
    RecordId,
    ShapedBlock,
    ShapedCodec,
    ShapedFrameError,
    Slices,
    U8,
    U16,
    U32,
    U64,
    Uuid,
    writeBlock,
} from "@surrealdb/sqon";
import { sameBytes } from "../../../../runtime/suites/bytes.ts";
import { at, bytesOf, defined, field, fields, instance, items } from "../narrow.ts";

const codec = new ShapedCodec();
const encode = (value: unknown) => codec.encode(value);
const UUID = new Uuid("01924b3c-f1a2-7e3d-a001-2f4b8c9d0e1f");

/**
 * Writes `rows` both ways and asserts the bytes match, then returns what they decode to so a
 * test can also say what the rows should have been.
 */
function same(rows: unknown[]): unknown[] {
    const shape = defined(deriveShape(rows));
    const columns = defined(Columns.collect(rows));

    const viaRow = writeBlock(shape, rows, encode);
    const viaColumn = columns.write(encode);

    expect(sameBytes(viaColumn, viaRow)).toBe(true);
    return new BlockReader().read(new ShapedBlock(viaColumn), codec.dynamic);
}

/** The column of `name` in the shape these rows settle on */
function column(rows: unknown[], name: string) {
    return Columns.collect(rows)?.shape.columns.find((c) => c.name === name);
}

describe("the same bytes as the row writer", () => {
    test("every scalar kind", () => {
        const rows = [
            {
                b: true,
                by: new Uint8Array([1, 2, 3]),
                d: new DateTime([1700000000n, 5n]),
                dec: new Decimal("1.25"),
                du: new Duration([90n, 1000n]),
                f: 1.5,
                i: 42,
                r: new RecordId("person", 1),
                s: "hello",
                u: UUID,
            },
        ];

        // Bytes come back as an ArrayBuffer, which is what a CBOR byte string decodes to, so
        // the one key which does not compare equal to what went in is checked on its contents
        const read = fields(at(same(rows), 0));
        expect(bytesOf(read.by)).toEqual(new Uint8Array([1, 2, 3]));
        expect({ ...read, by: undefined }).toEqual({ ...rows[0], by: undefined });
    });

    test("every sized number kind", () => {
        const rows = [
            {
                a: new I8(-8),
                b: new I16(-300),
                c: new I32(-70000),
                d: new U8(200),
                e: new U16(60000),
                f: new U32(4000000000),
                g: new U64(2n ** 63n + 1n),
                h: new F16(0.5),
                i: new F32(0.25),
            },
        ];

        expect(same(rows)).toEqual(rows);
    });

    test("a key missing from some rows", () => {
        expect(column([{ a: 1 }, {}], "a")?.flags).toBe(0b01);
        expect(same([{ a: 1, b: "x" }, { a: 2 }, { a: 3, b: "z" }])).toEqual([
            { a: 1, b: "x" },
            { a: 2 },
            { a: 3, b: "z" },
        ]);
    });

    test("a key which only later rows hold", () => {
        expect(same([{ a: 1 }, { a: 2, b: "x" }])).toEqual([{ a: 1 }, { a: 2, b: "x" }]);
    });

    test("null, NONE and absent together", () => {
        const read = same([{ v: 1 }, { v: null }, { v: undefined }, {}]);

        expect(read[0]).toEqual({ v: 1 });
        expect(read[1]).toEqual({ v: null });
        expect(Object.hasOwn(fields(at(read, 2)), "v")).toBe(true);
        expect(field(at(read, 2), "v")).toBe(undefined);
        expect(Object.hasOwn(fields(at(read, 3)), "v")).toBe(false);
    });

    test("a column whose kinds disagree becomes dynamic", () => {
        const rows = [{ v: 1 }, { v: "s" }, { v: true }];

        expect(column(rows, "v")?.kind).toBe(Kind.Dynamic);
        expect(same(rows)).toEqual(rows);
    });

    test("ints and floats in one column do not widen into each other", () => {
        // A float column would lose an int past 2^53, so disagreement goes dynamic instead
        const rows = [{ v: 1 }, { v: 1.5 }];

        expect(column(rows, "v")?.kind).toBe(Kind.Dynamic);
        expect(same(rows)).toEqual(rows);
    });

    test("a nested object becomes a node, not one CBOR item", () => {
        const rows = [{ meta: { a: 1, b: [1, 2] }, n: 1 }];

        // Its keys are columns of their own, listed right after it
        expect(column(rows, "meta")?.kind).toBe(Kind.Object);
        expect(column(rows, "meta")?.children).toBe(2);
        expect(Columns.collect(rows)?.shape.columns.map((c) => c.name)).toEqual([
            "meta",
            "a",
            "b",
            "n",
        ]);
        expect(same(rows)).toEqual(rows);
    });

    test("arrays of one element kind", () => {
        expect(same([{ t: ["a", "b"] }, { t: [] }, { t: ["c"] }])).toEqual([
            { t: ["a", "b"] },
            { t: [] },
            { t: ["c"] },
        ]);
        expect(same([{ n: [1, 2, 3] }, { n: [] }])).toEqual([{ n: [1, 2, 3] }, { n: [] }]);
    });

    test("a ragged array falls back to dynamic", () => {
        const rows = [{ v: [1, "two"] }, { v: [3] }];

        expect(column(rows, "v")?.kind).toBe(Kind.Dynamic);
        expect(same(rows)).toEqual(rows);
    });

    test("record keys of every kind", () => {
        const rows = [
            { id: new RecordId("t", 1) },
            { id: new RecordId("t", "s") },
            { id: new RecordId("t", UUID) },
            { id: new RecordId("t", [1, 2]) },
            { id: new RecordId("t", { a: 1 }) },
        ];

        expect(same(rows)).toEqual(rows);
    });

    test("records of one table hoist it, records of several carry it", () => {
        const one = [{ id: new RecordId("a", 1) }, { id: new RecordId("a", 2) }];
        const many = [{ id: new RecordId("a", 1) }, { id: new RecordId("b", 2) }];

        expect(column(one, "id")?.table).toBe("a");
        expect(column(many, "id")?.table).toBe("");
        expect(same(one)).toEqual(one);
        expect(same(many)).toEqual(many);
    });

    test("names outside the basic plane", () => {
        const rows = [{ "": 1, "\u{10000}": 2 }];

        expect(Columns.collect(rows)?.shape.columns.map((c) => c.name)).toEqual(["", "\u{10000}"]);
        expect(same(rows)).toEqual(rows);
    });

    test("names which collide with object internals", () => {
        // `__proto__: 1` in a literal makes no key and leaves the prototype alone
        const rows: unknown[] = [{ __proto__: 1, constructor: 2, hasOwnProperty: 3 }];
        expect(same(rows)).toEqual(rows);
    });

    test("negative zero and numbers past an int", () => {
        const rows = [{ v: -0 }, { v: -1 }];
        const read = same(rows);
        expect(Object.is(field(at(read, 0), "v"), -0)).toBe(true);

        expect(same([{ v: 1e300 }, { v: -1e300 }])).toEqual([{ v: 1e300 }, { v: -1e300 }]);
    });

    test("every int boundary", () => {
        const rows = [{ v: 0 }, { v: -1 }, { v: 0xffffffff }, { v: 2 ** 53 }, { v: -(2 ** 53) }];

        expect(same(rows)).toEqual([...rows.slice(0, -1), { v: -(2n ** 53n) }]);
    });

    test("leading U+FEFF belongs to each column name, text cell and string key", () => {
        const rows = [
            { "\uFEFFname": "\uFEFFfirst", name: "first", id: new RecordId("item", "\uFEFFone") },
            { "\uFEFFname": "\uFEFF\uFEFF", name: "", id: new RecordId("item", "\uFEFFtwo") },
        ];
        expect(same(rows)).toEqual(rows);
    });

    test("empty and unicode strings", () => {
        const rows = [{ s: "" }, { s: "x" }, { s: "héllo wörld 🎉" }, { s: "日本語" }];
        expect(same(rows)).toEqual(rows);
    });

    test("one row, and a row of one key", () => {
        expect(same([{ a: 1 }])).toEqual([{ a: 1 }]);
    });

    test("a wide row", () => {
        const rows = [Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, i]))];
        expect(same(rows)).toEqual(rows);
    });

    test("many rows keep their order", () => {
        const rows = Array.from({ length: 500 }, (_, i) => ({
            i,
            s: `v${i}`,
            ...(i % 3 === 0 ? { o: i } : {}),
        }));

        expect(same(rows)).toEqual(rows);
    });

    test("every row absent but the first", () => {
        expect(same([{ a: 1 }, {}, {}])).toEqual([{ a: 1 }, {}, {}]);
    });
});

describe("nested objects", () => {
    test("a node's keys are named once, however many rows follow", () => {
        const rows = Array.from({ length: 50 }, (_, i) => ({
            id: i,
            address: { line: `${i} Example Street`, city: `City${i % 5}` },
        }));

        const names = Columns.collect(rows)?.shape.columns.map((c) => c.name);
        expect(names).toEqual(["address", "city", "line", "id"]);
        expect(same(rows)).toEqual(rows);
    });

    test("nesting several levels deep", () => {
        const rows = [{ a: { b: { c: { d: { e: 1 } } } } }];

        expect(Columns.collect(rows)?.shape.depth).toBe(4);
        expect(same(rows)).toEqual(rows);
    });

    test("a node missing from some rows", () => {
        const rows = [{ a: { x: 1 } }, { b: 2 }, { a: { x: 3 } }];

        expect(column(rows, "a")?.flags).toBe(MAY_BE_ABSENT);
        expect(same(rows)).toEqual(rows);
    });

    test("a node which is null or NONE in some rows", () => {
        const rows = [{ a: { x: 1 } }, { a: null }, { a: undefined }, { a: { x: 2 } }];
        const read = same(rows);

        expect(read[0]).toEqual({ a: { x: 1 } });
        expect(read[1]).toEqual({ a: null });
        expect(field(at(read, 2), "a")).toBe(undefined);
        expect(read[3]).toEqual({ a: { x: 2 } });
    });

    test("keys which only some rows' nodes hold", () => {
        const rows = [{ a: { x: 1 } }, { a: { y: 2 } }, { a: { x: 3, y: 4 } }];

        expect(same(rows)).toEqual(rows);
    });

    test("an empty node", () => {
        const rows = [{ a: {} }, { a: { x: 1 } }];

        expect(column(rows, "a")?.kind).toBe(Kind.Object);
        expect(same(rows)).toEqual(rows);
    });

    test("every node empty", () => {
        const rows = [{ a: {} }, { a: {} }];

        expect(column(rows, "a")?.children).toBe(0);
        expect(same(rows)).toEqual(rows);
    });

    test("a key which is an object in one row and not in another goes dynamic", () => {
        const rows = [{ a: { x: 1 } }, { a: 5 }];

        expect(column(rows, "a")?.kind).toBe(Kind.Dynamic);
        expect(same(rows)).toEqual(rows);
    });

    test("a node holding every kind, including another node", () => {
        const rows = [
            {
                outer: {
                    inner: { deep: "value" },
                    when: new DateTime([1700000000n, 0n]),
                    who: new RecordId("person", 1),
                    n: 42,
                    s: "text",
                    maybe: null,
                },
            },
        ];

        expect(same(rows)).toEqual(rows);
    });

    test("siblings of a node are ordered with it, not around it", () => {
        const rows = [{ b: { z: 1, a: 2 }, a: 3, c: 4 }];

        // Depth first: a, then b with its own children in order, then c
        expect(Columns.collect(rows)?.shape.columns.map((c) => c.name)).toEqual([
            "a",
            "b",
            "a",
            "z",
            "c",
        ]);
        expect(same(rows)).toEqual(rows);
    });

    test("a value class is not mistaken for a node", () => {
        const rows = [
            {
                r: new RecordId("t", 1),
                d: new DateTime([1700000000n, 0n]),
                u: new Uuid("01924b3c-f1a2-7e3d-a001-2f4b8c9d0e1f"),
                dec: new Decimal("1.5"),
            },
        ];

        expect(column(rows, "r")?.kind).toBe(Kind.Record);
        expect(column(rows, "d")?.kind).toBe(Kind.Datetime);
        expect(column(rows, "u")?.kind).toBe(Kind.Uuid);
        expect(column(rows, "dec")?.kind).toBe(Kind.Decimal);
        expect(same(rows)).toEqual(rows);
    });

    test("nesting past what a shape may hold is refused", () => {
        // A shape nests object columns 32 deep at most
        let deep: Record<string, unknown> = { leaf: 1 };
        for (let i = 0; i < 40; i++) deep = { down: deep };

        expect(Columns.collect([deep])).toBeUndefined();
    });

    test("a node is smaller than the CBOR item it replaces", () => {
        const rows = Array.from({ length: 200 }, (_, i) => ({
            id: i,
            address: {
                addressLine: `${i} Example Street`,
                cityName: `City${i % 50}`,
                postalCode: `PC${i % 900}`,
            },
        }));

        const block = codec.block(rows);
        expect(block).toBeDefined();
        expect(defined(block).length).toBeLessThan(
            new ShapedCodec({ blockThreshold: Number.POSITIVE_INFINITY }).encode(rows).length,
        );
    });
});

describe("what a block must not change about a value", () => {
    test("a column named __proto__ reads back as plain CBOR would", () => {
        // A block has to agree with CBOR about `__proto__`. Both now read it as a key, as the
        // server holds it, where 2.x set the decoded object's prototype from it. A computed
        // key makes a real own property; `{ __proto__: 1 }` in a literal would not
        const rows = [{ ["__proto__"]: 1, other: 2 }];

        const cbor = new CborCodec({});
        const viaCbor = fields(at(items(cbor.decode(cbor.encode(rows))), 0));
        const viaBlock = fields(at(same(rows), 0));

        expect(Object.keys(viaBlock)).toEqual(Object.keys(viaCbor));
        expect(Object.keys(viaBlock)).toEqual(["__proto__", "other"]);
        expect(Object.getPrototypeOf(viaBlock)).toBe(Object.prototype);
    });

    test("the encoder's clone keeps the fields CBOR would have written", () => {
        // Every object of a request passes through that clone, block or not, so it has to take
        // the keys the CBOR encoder takes: own and enumerable, nothing off the prototype chain
        const value: Record<string, unknown> = { other: 2 };
        Object.defineProperty(value, "hidden", { value: 4, enumerable: false });

        const text = Array.from(codec.encode(value), (byte) => String.fromCharCode(byte)).join("");
        expect(text).toContain("other");
        expect(text).not.toContain("hidden");
    });

    test("a property inherited from Object.prototype is not a column", () => {
        Reflect.set(Object.prototype, "polluted", "oops");
        try {
            const rows = [{ real: 1 }];
            expect(Columns.collect(rows)?.shape.columns.map((c) => c.name)).toEqual(["real"]);
            expect(same(rows)).toEqual(rows);
        } finally {
            Reflect.deleteProperty(Object.prototype, "polluted");
        }
    });

    test("a decode visitor sees the values a column builds", () => {
        const seen: string[] = [];
        const visiting = new ShapedCodec({
            valueDecodeVisitor: (v) => {
                if (v instanceof RecordId) seen.push("record");
                if (v instanceof DateTime) seen.push("datetime");
                if (v instanceof U8) seen.push("u8");
                return v;
            },
        });

        const rows = [
            { d: new DateTime([1700000000n, 0n]), id: new RecordId("t", 1), n: new U8(7) },
        ];
        const block = defined(Columns.collect(rows)).write((v) => visiting.encode(v));
        visiting.rows(new ShapedBlock(block), new BlockReader());

        // The CBOR path runs the visitor from each tag handler; a column must too
        expect(seen.sort()).toEqual(["datetime", "record", "u8"]);
    });

    test("a numeric record id key above 2^53 keeps the type CBOR gives it", () => {
        const key = 2 ** 53 + 2;
        const rows = [{ id: new RecordId("t", key) }];

        // A record id key is never a float, so CBOR writes such a number as the integer it is,
        // where 2.x wrote a float the server refuses; it reads back as a bigint either way
        const read = instance(field(at(same(rows), 0), "id"), RecordId);
        expect(read.id).toBe(BigInt(key));
    });

    test("a record id key past an int is refused, not wrapped into range", () => {
        // Writing it into the eight-byte slot would make it -(2^63). 3.0 refuses it sooner, when
        // the record id is made, as no key can be a number past i64
        expect(() => new RecordId("t", 2n ** 63n)).toThrow(InvalidRecordIdError);
    });

    test("a record id key at the edge of an int still fits its slot", () => {
        const rows = [
            { id: new RecordId("t", 2n ** 63n - 1n) },
            { id: new RecordId("t", -(2n ** 63n)) },
        ];

        expect(same(rows)).toEqual(rows);
    });

    test("useNativeDates is honoured by a datetime column, as it is by the CBOR path", () => {
        const native = new ShapedCodec({ useNativeDates: true });
        const rows = [{ d: new DateTime([1700000000n, 0n]) }];

        const columns = defined(Columns.collect(rows));
        const block = columns.write((v) => native.encode(v));
        const read = at(native.rows(new ShapedBlock(block), new BlockReader()), 0);

        expect(field(read, "d")).toBeInstanceOf(Date);
        // And without the option it is a DateTime, as it always was
        const plain = at(codec.rows(new ShapedBlock(block), new BlockReader()), 0);
        expect(field(plain, "d")).toBeInstanceOf(DateTime);
    });

    test("a codec with an encode visitor does not write blocks", () => {
        const visiting = new ShapedCodec({
            valueEncodeVisitor: (v) => (typeof v === "string" ? v.toUpperCase() : v),
        });
        const rows = Array.from({ length: 200 }, (_, i) => ({
            someLongKeyName: `value${i}`,
            anotherLongKeyName: `other${i}`,
        }));

        // A block writes its columns itself and never reaches the encoder's walk, so a visitor
        // would apply to a short array and not a long one. It declines to block instead.
        expect(visiting.block(rows)).toBeUndefined();
        // The fallback must still apply the visitor through the ordinary codec.
        expect(visiting.decode<string[]>(visiting.encode(["row"]))).toEqual(["ROW"]);
    });
});

describe("rows a block cannot carry", () => {
    test("a variable array claiming more slices than its bytes hold", () => {
        // The count is read off the wire; allocating for it before checking would ask for
        // sixteen gigabytes from four bytes of payload
        const slices = new Uint8Array([0xff, 0xff, 0xff, 0xff]);
        expect(() => new Slices(new ByteReader(slices), 0xffffffff)).toThrow(ShapedFrameError);
    });

    test("an empty array", () => {
        expect(Columns.collect([])).toBeUndefined();
        expect(deriveShape([])).toBeUndefined();
    });

    test("entries which are not plain objects", () => {
        expect(Columns.collect([{ a: 1 }, 2])).toBeUndefined();
        expect(Columns.collect(["a"])).toBeUndefined();
        expect(Columns.collect([[1, 2]])).toBeUndefined();
        expect(Columns.collect([new RecordId("t", 1)])).toBeUndefined();
    });

    test("rows with no keys", () => {
        expect(Columns.collect([{}, {}])).toBeUndefined();
    });

    test("more columns than a shape may hold", () => {
        const wide = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, i]));
        expect(Columns.collect([wide])).toBeUndefined();
    });
});

describe("the two writers agree on random rows", () => {
    /** A small deterministic generator, so a failure can be reproduced from its seed */
    function random(seed: number): () => number {
        let state = seed >>> 0;
        return () => {
            state = (state * 1664525 + 1013904223) >>> 0;
            return state / 0x1_0000_0000;
        };
    }

    const makers: ((r: () => number) => unknown)[] = [
        (r) => Math.floor(r() * 1000),
        (r) => r() * 1000,
        (r) => r() > 0.5,
        (r) => `s${Math.floor(r() * 1000)}`,
        (r) => new U8(Math.floor(r() * 256)),
        (r) => new DateTime([BigInt(Math.floor(r() * 1e9)), 0n]),
        (r) => new RecordId("t", Math.floor(r() * 100)),
        (r) => new Decimal(`${Math.floor(r() * 100)}.25`),
        (r) => [Math.floor(r() * 10), Math.floor(r() * 10)],
        // Nodes, including ones whose own keys come and go, so the nesting is exercised too
        (r) => ({ nested: Math.floor(r() * 10) }),
        (r) => (r() > 0.5 ? { a: Math.floor(r() * 10) } : { b: `s${Math.floor(r() * 10)}` }),
        (r) => ({ deep: { deeper: { leaf: Math.floor(r() * 10) } } }),
        () => ({}),
        () => null,
        () => undefined,
    ];

    test("200 random row sets produce identical bytes", () => {
        let checked = 0;

        for (let seed = 1; seed <= 200; seed++) {
            const r = random(seed);
            const keyCount = 1 + Math.floor(r() * 6);
            const keys = Array.from({ length: keyCount }, (_, k) => `k${k}`);
            const rowCount = 1 + Math.floor(r() * 12);

            const rows: Record<string, unknown>[] = [];
            for (let i = 0; i < rowCount; i++) {
                const row: Record<string, unknown> = {};
                for (const key of keys) {
                    // Sometimes a key is simply not there, which is its own state
                    if (r() < 0.25) continue;
                    const maker = at(makers, Math.floor(r() * makers.length));
                    row[key] = maker(r);
                }
                rows.push(row);
            }

            const shape = deriveShape(rows);
            const columns = Columns.collect(rows);
            if (!shape || !columns) continue;

            const viaRow = writeBlock(shape, rows, encode);
            const viaColumn = columns.write(encode);

            if (!sameBytes(viaColumn, viaRow)) {
                throw new Error(`seed ${seed}: the writers disagree`);
            }

            // And both are readable, giving back what went in
            const read = new BlockReader().read(new ShapedBlock(viaColumn), codec.dynamic);
            expect(read).toEqual(rows);
            checked++;
        }

        // The generator must actually be producing blocks, or this proves nothing
        expect(checked).toBeGreaterThan(150);
    });
});

describe("the codec uses it", () => {
    const row = (i: number) => ({
        emailAddress: `person${i}@example.com`,
        familyName: `Family${i}`,
        givenName: `Given${i}`,
        isActive: i % 2 === 0,
        registeredAt: new DateTime([BigInt(1700000000 + i), 0n]),
    });

    test("a request carries the same bytes it did before", () => {
        const rows = Array.from({ length: 200 }, (_, i) => row(i));

        const block = codec.block(rows);
        expect(block).toBeDefined();

        // The block the codec sends is the one the row writer would have produced
        const shape = defined(deriveShape(rows));
        const viaRow = writeBlock(shape, rows, encode);
        expect(defined(block).subarray(7)).toEqual(viaRow);
    });

    test("and the rows survive a round trip through it", () => {
        const rows = Array.from({ length: 200 }, (_, i) => row(i));
        const back = codec.decode<{ rows: ShapedBlock }>(codec.encode({ rows }));

        expect(back.rows).toBeInstanceOf(ShapedBlock);
        expect(codec.rows(back.rows, new BlockReader())).toEqual(rows);
    });
});

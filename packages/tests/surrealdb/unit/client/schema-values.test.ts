/**
 * The value schemas of `surrealdb/schema` against the protocol's CBOR vectors (spec/vectors in
 * surrealdb-protocol): every value the codec of the wire reads from a vector is decoded by its
 * schema, encoded again, and written back to the wire, and must come back equal. A `FromString`
 * schema must also carry it through its text. The vectors of the second CBOR format carry the
 * sized numbers, which plain CBOR widens.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
    CborCodec,
    DateTime,
    Decimal,
    Duration,
    equals,
    F16,
    F32,
    FileRef,
    Float,
    Geometry,
    GeometryCollection,
    GeometryLine,
    GeometryMultiLine,
    GeometryMultiPoint,
    GeometryMultiPolygon,
    GeometryPoint,
    GeometryPolygon,
    I8,
    I16,
    I32,
    Range,
    RecordId,
    RecordIdRange,
    StringRecordId,
    Table,
    U8,
    U16,
    U32,
    U64,
    Uuid,
} from "@surrealdb/sqon";
import { type Schema, SchemaParser } from "effect";
import { parse } from "yaml";
import * as SurrealSchema from "../../../../sdk/src/schema/index.ts";

interface Vector {
    readonly name: string;
    readonly kind: "canonical" | "decode" | "reject";
    readonly cbor: string;
    readonly formats?: ReadonlyArray<string>;
}

const protocolDir = (): string => {
    for (let dir = import.meta.dir; dir !== dirname(dir); dir = dirname(dir)) {
        const candidate = join(dir, "node_modules", "@surrealdb", "protocol");
        if (existsSync(candidate)) return candidate;
    }
    throw new Error("@surrealdb/protocol is not installed");
};

const load = (file: string, format: string): ReadonlyArray<Vector> => {
    const read: { readonly vectors: ReadonlyArray<Vector> } = parse(
        readFileSync(join(protocolDir(), "spec", "vectors", file), "utf8"),
    );
    return read.vectors.filter(
        (vector) =>
            vector.kind !== "reject" &&
            (vector.formats === undefined || vector.formats.includes(format)),
    );
};

/** The schema of each class of value, and the schema that carries it through text, if any. */
type Entry = readonly [
    label: string,
    is: (value: unknown) => boolean,
    schema: Schema.Codec<unknown, unknown>,
    text?: Schema.Codec<unknown, string>,
];
const entries: ReadonlyArray<Entry> = [
    ["RecordIdRange", (v) => v instanceof RecordIdRange, SurrealSchema.RecordIdRangeSchema],
    ["RecordId", (v) => v instanceof RecordId, SurrealSchema.RecordIdSchema],
    ["StringRecordId", (v) => v instanceof StringRecordId, SurrealSchema.StringRecordIdSchema],
    ["Table", (v) => v instanceof Table, SurrealSchema.TableSchema],
    [
        "DateTime",
        (v) => v instanceof DateTime,
        SurrealSchema.DateTimeSchema,
        SurrealSchema.DateTimeFromString,
    ],
    [
        "Duration",
        (v) => v instanceof Duration,
        SurrealSchema.DurationSchema,
        SurrealSchema.DurationFromString,
    ],
    [
        "Decimal",
        (v) => v instanceof Decimal,
        SurrealSchema.DecimalSchema,
        SurrealSchema.DecimalFromString,
    ],
    ["Uuid", (v) => v instanceof Uuid, SurrealSchema.UuidSchema, SurrealSchema.UuidFromString],
    ["FileRef", (v) => v instanceof FileRef, SurrealSchema.FileRefSchema],
    ["Range", (v) => v instanceof Range, SurrealSchema.RangeSchema],
    ["Geometry", (v) => v instanceof Geometry, SurrealSchema.GeometrySchema],
    [
        "GeometryCollection",
        (v) => v instanceof GeometryCollection,
        SurrealSchema.GeometryCollectionSchema,
    ],
    ["GeometryLine", (v) => v instanceof GeometryLine, SurrealSchema.GeometryLineSchema],
    [
        "GeometryMultiLine",
        (v) => v instanceof GeometryMultiLine,
        SurrealSchema.GeometryMultiLineSchema,
    ],
    [
        "GeometryMultiPoint",
        (v) => v instanceof GeometryMultiPoint,
        SurrealSchema.GeometryMultiPointSchema,
    ],
    [
        "GeometryMultiPolygon",
        (v) => v instanceof GeometryMultiPolygon,
        SurrealSchema.GeometryMultiPolygonSchema,
    ],
    ["GeometryPoint", (v) => v instanceof GeometryPoint, SurrealSchema.GeometryPointSchema],
    ["GeometryPolygon", (v) => v instanceof GeometryPolygon, SurrealSchema.GeometryPolygonSchema],
    ["I8", (v) => v instanceof I8, SurrealSchema.I8Schema],
    ["U8", (v) => v instanceof U8, SurrealSchema.U8Schema],
    ["I16", (v) => v instanceof I16, SurrealSchema.I16Schema],
    ["U16", (v) => v instanceof U16, SurrealSchema.U16Schema],
    ["I32", (v) => v instanceof I32, SurrealSchema.I32Schema],
    ["U32", (v) => v instanceof U32, SurrealSchema.U32Schema],
    ["U64", (v) => v instanceof U64, SurrealSchema.U64Schema],
    ["F16", (v) => v instanceof F16, SurrealSchema.F16Schema],
    ["F32", (v) => v instanceof F32, SurrealSchema.F32Schema],
];

/** Every value of a class with a schema, found anywhere inside a decoded vector. */
const valuesIn = (value: unknown, found: Array<readonly [Entry, unknown]>): void => {
    // Every schema the value meets: a polygon is checked by `GeometrySchema` and by
    // `GeometryPolygonSchema`, each geometry by the schema of its own class.
    const matched = entries.filter(([, is]) => is(value));
    if (matched.length > 0) {
        for (const entry of matched) found.push([entry, value]);
        return;
    }
    if (Array.isArray(value)) for (const item of value) valuesIn(item, found);
    else if (value instanceof Map) for (const item of value.values()) valuesIn(item, found);
    else if (value !== null && typeof value === "object" && !(value instanceof Uint8Array)) {
        for (const item of Object.values(value)) valuesIn(item, found);
    }
};

/*
 * Every vector's text must read back as its value. Two once failed, both defects of the value
 * that `@surrealdb/sqon` 2.2.2 wrote wrongly as text: a time before 1970 with a fraction was
 * written a second late (`[-1, 999999999]` as `1970-01-01T00:00:00.999999999Z`), and the last
 * nanosecond of the year 9999 was carried into the year 10000. The tests named
 * `datetime-pre-epoch-last-nanosecond` and `datetime-year-9999` prove both fixed (decision 26).
 */

const unhex = (text: string) => new Uint8Array(Buffer.from(text, "hex"));

const suite = (file: string, format: string, codec: CborCodec) => {
    const vectors = load(file, format);
    const seen = new Set<string>();

    describe(`${file} as ${format}`, () => {
        for (const vector of vectors) {
            test(vector.name, () => {
                const found: Array<readonly [Entry, unknown]> = [];
                valuesIn(codec.decode<unknown>(unhex(vector.cbor)), found);
                for (const [[label, , schema, text], value] of found) {
                    seen.add(label);
                    const decoded = SchemaParser.decodeUnknownSync(schema)(value);
                    expect(decoded).toBe(value);
                    const encoded = SchemaParser.encodeUnknownSync(schema)(decoded);
                    const wire = codec.decode<unknown>(codec.encode(encoded));
                    expect(equals(wire, value)).toBe(true);
                    if (text === undefined) continue;
                    const written = SchemaParser.encodeUnknownSync(text)(value);
                    const back = SchemaParser.decodeUnknownSync(text)(written);
                    expect(equals(back, value)).toBe(true);
                }
            });
        }
    });
    return seen;
};

const plain = suite("cbor.yaml", "cbor", new CborCodec({}));
const second = suite("cbor2.yaml", "cbor.2", new CborCodec({ version: 2 }));

describe("every value schema meets a vector", () => {
    test("each class with a schema appears in the vectors of one format or the other", () => {
        const seen = new Set([...plain, ...second]);
        const missing = entries.map(([label]) => label).filter((label) => !seen.has(label));
        expect(missing).toEqual([]);
    });
});

describe("a schema refuses what is not its value", () => {
    test("a record id of another table, and text where a value is wanted", () => {
        const person = new RecordId("person", "ada");
        expect(SchemaParser.decodeUnknownSync(SurrealSchema.RecordIdOf("person"))(person)).toBe(
            person,
        );
        expect(() =>
            SchemaParser.decodeUnknownSync(SurrealSchema.RecordIdOf("company"))(person),
        ).toThrow();
        expect(() =>
            SchemaParser.decodeUnknownSync(SurrealSchema.TableOf("company"))(new Table("person")),
        ).toThrow();
        expect(() =>
            SchemaParser.decodeUnknownSync(SurrealSchema.RecordIdSchema)("person:ada"),
        ).toThrow();
    });

    test("text that does not parse is the schema's issue, not a throw of the constructor", () => {
        for (const schema of [
            SurrealSchema.DateTimeFromString,
            SurrealSchema.DurationFromString,
            SurrealSchema.UuidFromString,
        ]) {
            const result = SchemaParser.decodeUnknownResult(schema)("not a value");
            expect(result._tag).toBe("Failure");
        }
    });

    test("a float schema distinguishes a preserved float from a plain integer", () => {
        const codec = new CborCodec({ preserveIntegralFloats: true });
        const decode = SchemaParser.decodeUnknownSync(SurrealSchema.FloatSchema);
        const fromNumber = SchemaParser.decodeUnknownSync(SurrealSchema.FloatFromNumber);
        const asNumber = SchemaParser.encodeUnknownSync(SurrealSchema.FloatFromNumber);
        for (const number of [2, -0]) {
            const input = fromNumber(number);
            expect(input).toBeInstanceOf(Float);
            const received = decode(codec.decode(codec.encode(input)));
            expect(asNumber(received)).toBe(number);
        }
        expect(SchemaParser.decodeUnknownResult(SurrealSchema.FloatSchema)(2)._tag).toBe("Failure");
        expect(SchemaParser.decodeUnknownResult(SurrealSchema.FloatFromNumber)("2")._tag).toBe(
            "Failure",
        );
    });

    test("a number that does not fit a width is refused", () => {
        expect(SchemaParser.decodeUnknownSync(SurrealSchema.U8FromNumber)(255).value).toBe(255);
        expect(SchemaParser.decodeUnknownResult(SurrealSchema.U8FromNumber)(256)._tag).toBe(
            "Failure",
        );
        expect(SchemaParser.decodeUnknownResult(SurrealSchema.I8FromNumber)(-129)._tag).toBe(
            "Failure",
        );
    });
});

/**
 * The value vectors of SurrealDB's protocol specification, `spec/vectors` in the
 * `@surrealdb/protocol` package, run through the codecs of `@surrealdb/sqon` with no server:
 * `cbor` against cbor.yaml, and `cbor.2` against cbor.yaml and cbor2.yaml.
 *
 * - A `canonical` vector decodes to its value, and its value encodes to bytes that decode to
 *   the same value. Under cbor.2 the sized numbers encode to exactly the server's bytes.
 * - A `decode` vector decodes to its value.
 * - A `reject` vector is refused, but for the few in `READ` below, each with its reason.
 *
 * proto.yaml holds the same values as protobuf, which no codec of this package speaks.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
    BigDecimal,
    BoundExcluded,
    BoundIncluded,
    CborCodec,
    DateTime,
    Decimal,
    Duration,
    F16,
    F32,
    FileRef,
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
    Interval,
    PlainDate,
    PlainTime,
    Range,
    RecordId,
    RecordIdRange,
    Regex,
    SizedNumber,
    StringRecordId,
    Table,
    Timestamp,
    U8,
    U16,
    U32,
    U64,
    Uuid,
} from "@surrealdb/sqon";
import { parse } from "yaml";

// ---- typed JSON, as spec/README.md defines it --------------------------------------------

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
type JsonObject = { readonly [key: string]: Json };

const formats = ["cbor", "cbor.2"] as const;
type Format = (typeof formats)[number];

interface Vector {
    readonly name: string;
    readonly kind: "canonical" | "decode" | "reject";
    readonly value: Json;
    readonly cbor: string;
    readonly formats: readonly string[] | undefined;
}

/** A failure of the fixture itself, not of the codec */
function broken(message: string): never {
    throw new Error(`The vectors are not as this test reads them: ${message}`);
}

function isJson(value: unknown): value is Json {
    if (value === null) return true;
    switch (typeof value) {
        case "boolean":
        case "number":
        case "string":
            return true;
        case "object":
            return Array.isArray(value)
                ? value.every(isJson)
                : Object.values(value).every((item) => isJson(item));
    }
    return false;
}

const isObject = (json: Json | undefined): json is JsonObject =>
    typeof json === "object" && json !== null && !Array.isArray(json);

const isArray = (json: Json | undefined): json is readonly Json[] => Array.isArray(json);

function field(json: Json, key: string): Json {
    if (!isObject(json) || !(key in json)) broken(`no ${key} in ${JSON.stringify(json)}`);
    return json[key] ?? null;
}

const text = (json: Json): string => (typeof json === "string" ? json : broken("not text"));
const list = (json: Json): readonly Json[] => (isArray(json) ? json : broken("not a list"));

function protocolDir(): string {
    for (let dir = import.meta.dir; dir !== dirname(dir); dir = dirname(dir)) {
        const candidate = join(dir, "node_modules", "@surrealdb", "protocol");
        if (existsSync(candidate)) return candidate;
    }
    return broken("@surrealdb/protocol is not installed");
}

function load(file: string): Vector[] {
    const parsed: unknown = parse(
        readFileSync(join(protocolDir(), "spec", "vectors", file), "utf8"),
    );
    if (!isJson(parsed)) return broken(`${file} is not JSON`);
    return list(field(parsed, "vectors")).map((entry) => {
        const kind = field(entry, "kind");
        if (kind !== "canonical" && kind !== "decode" && kind !== "reject") broken(`kind ${kind}`);
        const listed = isObject(entry) ? entry.formats : undefined;
        return {
            name: text(field(entry, "name")),
            kind,
            value: isObject(entry) && "value" in entry ? (entry.value ?? null) : null,
            cbor: text(field(entry, "cbor")),
            formats: listed === undefined ? undefined : list(listed).map(text),
        };
    });
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const unhex = (digits: string) => new Uint8Array(Buffer.from(digits, "hex"));

/** The sized numbers of cbor.2, by their typed JSON key */
const SIZED = {
    $i8: (n: number) => new I8(n),
    $u8: (n: number) => new U8(n),
    $i16: (n: number) => new I16(n),
    $u16: (n: number) => new U16(n),
    $i32: (n: number) => new I32(n),
    $u32: (n: number) => new U32(n),
    $f16: (n: number) => new F16(n),
    $f32: (n: number) => new F32(n),
} as const;

const TYPED = new Set<string>([
    "$none",
    "$int",
    "$float",
    "$decimal",
    "$string",
    "$bytes",
    "$uuid",
    "$datetime",
    "$duration",
    "$array",
    "$object",
    "$set",
    "$table",
    "$record",
    "$range",
    "$file",
    "$geometry",
    "$regex",
    "$date",
    "$time",
    "$timestamp",
    "$interval",
    "$bigdecimal",
    "$u64",
    ...Object.keys(SIZED),
]);

/** The typed key of a typed JSON value, and its argument */
function typed(json: Json): readonly [string, Json] | undefined {
    if (!isObject(json)) return undefined;
    const keys = Object.keys(json);
    const [key] = keys;
    return keys.length === 1 && key !== undefined && TYPED.has(key)
        ? [key, json[key] ?? null]
        : undefined;
}

/** A typed JSON float: a number, or "NaN", "Infinity", "-Infinity" or "-0" */
const float = (json: Json): number => (json === "-0" ? -0 : Number(json));

const integer = (json: Json): bigint =>
    typeof json === "number" || typeof json === "string" ? BigInt(json) : broken("not an integer");

function durationNanos(json: Json): bigint {
    const [seconds = null, nanos = null] = list(json);
    return integer(seconds) * 1_000_000_000n + integer(nanos);
}

/** A typed JSON interval: months, days and microseconds, as the server holds them */
function intervalOf(json: Json): Interval {
    const [months = null, days = null, micros = null] = list(json);
    return new Interval([Number(integer(months)), Number(integer(days)), integer(micros)]);
}

function sizedOf(key: string, arg: Json): SizedNumber | undefined {
    if (key === "$u64") return new U64(integer(arg));
    for (const [name, make] of Object.entries(SIZED)) {
        if (name === key) return make(float(arg));
    }
    return undefined;
}

/** The value of the SDK for a typed JSON value */
function fromJson(json: Json): unknown {
    if (json === null || typeof json !== "object") return json;
    if (isArray(json)) return json.map(fromJson);

    const found = typed(json);
    if (!found) return Object.fromEntries(Object.entries(json).map(([k, v]) => [k, fromJson(v)]));
    const [key, arg] = found;

    const sized = sizedOf(key, arg);
    if (sized) return sized;

    switch (key) {
        case "$none":
            return undefined;
        case "$int":
            return integer(arg);
        case "$float":
            return float(arg);
        case "$decimal":
            return new Decimal(text(arg));
        case "$string":
            return text(arg);
        case "$bytes":
            return unhex(text(arg));
        case "$uuid":
            return new Uuid(text(arg));
        case "$datetime":
            return new DateTime(text(arg));
        case "$duration":
            return Duration.nanoseconds(durationNanos(arg));
        case "$array":
            return list(arg).map(fromJson);
        case "$object":
            // The escape of an object whose one key looks typed: its keys are read as they are
            return Object.fromEntries(
                Object.entries(isObject(arg) ? arg : broken("not an object")).map(([k, v]) => [
                    k,
                    fromJson(v),
                ]),
            );
        case "$set":
            return new Set(list(arg).map(fromJson));
        case "$table":
            return new Table(text(arg));
        case "$record": {
            const id = fromJson(field(arg, "key"));
            const table = text(field(arg, "table"));
            if (id instanceof Range) return new RecordIdRange(table, id.begin, id.end);
            if (
                typeof id === "string" ||
                typeof id === "number" ||
                typeof id === "bigint" ||
                id instanceof Uuid
            ) {
                return new RecordId(table, id);
            }
            if (Array.isArray(id)) return new RecordId(table, [...id]);
            if (typeof id === "object" && id !== null) {
                return new RecordId(table, Object.fromEntries(Object.entries(id)));
            }
            return broken(`a record key ${String(id)}`);
        }
        case "$range":
            return new Range(boundOf(field(arg, "start")), boundOf(field(arg, "end")));
        case "$file":
            return new FileRef(text(field(arg, "bucket")), text(field(arg, "key")));
        case "$geometry":
            return geometryOf(arg);
        case "$date":
            return new PlainDate(text(arg));
        case "$time":
            return new PlainTime(text(arg));
        case "$timestamp":
            return new Timestamp(text(arg));
        case "$interval":
            return intervalOf(arg);
        case "$bigdecimal":
            return new BigDecimal(text(arg));
        case "$regex":
            return new Regex(text(arg));
    }
    return broken(`no value for ${key}`);
}

function boundOf(json: Json) {
    if (json === null) return undefined;
    if (isObject(json) && "included" in json)
        return new BoundIncluded(fromJson(json.included ?? null));
    return new BoundExcluded(fromJson(field(json, "excluded")));
}

const coordinate = (json: Json): number =>
    typeof json === "number" ? json : float(field(json, "$float"));

function pointOf(json: Json): GeometryPoint {
    const [x = null, y = null] = list(json);
    return new GeometryPoint([coordinate(x), coordinate(y)]);
}

function lineOf(json: Json): GeometryLine {
    const [first = null, second = null, ...rest] = list(json);
    return new GeometryLine([pointOf(first), pointOf(second), ...rest.map(pointOf)]);
}

function polygonOf(json: Json): GeometryPolygon {
    const [outer = null, ...inner] = list(json);
    return new GeometryPolygon([lineOf(outer), ...inner.map(lineOf)]);
}

function geometryOf(json: Json): Geometry {
    const type = text(field(json, "type"));
    if (type === "GeometryCollection") {
        return new GeometryCollection(nonEmpty(list(field(json, "geometries")).map(geometryOf)));
    }
    const coordinates = field(json, "coordinates");
    switch (type) {
        case "Point":
            return pointOf(coordinates);
        case "LineString":
            return lineOf(coordinates);
        case "Polygon":
            return polygonOf(coordinates);
        case "MultiPoint":
            return new GeometryMultiPoint(nonEmpty(list(coordinates).map(pointOf)));
        case "MultiLineString":
            return new GeometryMultiLine(nonEmpty(list(coordinates).map(lineOf)));
        case "MultiPolygon":
            return new GeometryMultiPolygon(nonEmpty(list(coordinates).map(polygonOf)));
    }
    return broken(`a geometry of type ${type}`);
}

function nonEmpty<A>(items: A[]): [A, ...A[]] {
    const [first, ...rest] = items;
    return first === undefined ? broken("an empty collection") : [first, ...rest];
}

/** Whether a decoded value is the typed JSON value */
function matches(expected: Json, actual: unknown): boolean {
    if (expected === null || typeof expected === "boolean" || typeof expected === "string") {
        return actual === expected;
    }
    if (typeof expected === "number") {
        return typeof actual === "bigint" ? actual === BigInt(expected) : actual === expected;
    }
    if (isArray(expected)) {
        return (
            Array.isArray(actual) &&
            actual.length === expected.length &&
            expected.every((item, i) => matches(item, actual[i]))
        );
    }

    const found = typed(expected);
    if (!found) return matchesObject(expected, actual);
    const [key, arg] = found;

    const sized = sizedOf(key, arg);
    if (sized) {
        return (
            actual instanceof SizedNumber &&
            actual.kind === sized.kind &&
            Object.is(actual.value, sized.value)
        );
    }

    switch (key) {
        case "$none":
            return actual === undefined;
        case "$int":
            return (
                (typeof actual === "bigint" || typeof actual === "number") &&
                BigInt(actual) === integer(arg)
            );
        case "$float":
            // A float and an integer both read as number, so an integral float reads back as
            // an integer: compare the number
            return typeof actual === "number" && Object.is(actual, float(arg));
        case "$decimal":
            return actual instanceof Decimal && actual.equals(new Decimal(text(arg)));
        case "$string":
            return actual === arg;
        case "$bytes":
            return (
                (actual instanceof ArrayBuffer || actual instanceof Uint8Array) &&
                hex(new Uint8Array(actual)) === arg
            );
        case "$uuid":
            return actual instanceof Uuid && actual.toString() === arg;
        case "$datetime":
            return (
                actual instanceof DateTime &&
                actual.nanoseconds === new DateTime(text(arg)).nanoseconds
            );
        case "$duration":
            return actual instanceof Duration && actual.nanoseconds === durationNanos(arg);
        case "$array":
            return matches(arg, actual);
        case "$object":
            return matchesObject(isObject(arg) ? arg : broken("not an object"), actual);
        case "$set": {
            if (!(actual instanceof Set) || actual.size !== list(arg).length) return false;
            const left = [...actual];
            return list(arg).every((item) => {
                const i = left.findIndex((candidate) => matches(item, candidate));
                if (i < 0) return false;
                left.splice(i, 1);
                return true;
            });
        }
        case "$table":
            return actual instanceof Table && actual.name === arg;
        case "$record": {
            const table = text(field(arg, "table"));
            const id = field(arg, "key");
            if (actual instanceof RecordIdRange) {
                const range = typed(id);
                return (
                    actual.table.name === table &&
                    range?.[0] === "$range" &&
                    matchesRange(range[1], actual.begin, actual.end)
                );
            }
            return (
                actual instanceof RecordId && actual.table.name === table && matches(id, actual.id)
            );
        }
        case "$range":
            return actual instanceof Range && matchesRange(arg, actual.begin, actual.end);
        case "$file":
            return (
                actual instanceof FileRef &&
                actual.bucket === text(field(arg, "bucket")) &&
                actual.key === text(field(arg, "key"))
            );
        case "$geometry":
            return actual instanceof Geometry && matchesGeoJson(arg, actual.toJSON());
        case "$date":
            return actual instanceof PlainDate && actual.equals(new PlainDate(text(arg)));
        case "$time":
            return actual instanceof PlainTime && actual.equals(new PlainTime(text(arg)));
        case "$timestamp":
            return actual instanceof Timestamp && actual.equals(new Timestamp(text(arg)));
        case "$interval":
            // The parts as written: the server keeps them so on the wire
            return actual instanceof Interval && actual.identical(intervalOf(arg));
        case "$bigdecimal":
            // Positional, with the scale as written
            return actual instanceof BigDecimal && actual.toString() === text(arg);
        case "$regex":
            return actual instanceof Regex && actual.pattern === text(arg);
    }
    return false;
}

function matchesObject(expected: JsonObject, actual: unknown): boolean {
    if (typeof actual !== "object" || actual === null || Array.isArray(actual)) return false;
    const entries = Object.entries(expected);
    return (
        Object.keys(actual).length === entries.length &&
        entries.every(([k, v]) => Object.hasOwn(actual, k) && matches(v, Reflect.get(actual, k)))
    );
}

function matchesRange(expected: Json, begin: unknown, end: unknown): boolean {
    return (
        matchesBound(field(expected, "start"), begin) && matchesBound(field(expected, "end"), end)
    );
}

function matchesBound(expected: Json, actual: unknown): boolean {
    if (expected === null) return actual === undefined;
    if (isObject(expected) && "included" in expected) {
        return actual instanceof BoundIncluded && matches(expected.included ?? null, actual.value);
    }
    return actual instanceof BoundExcluded && matches(field(expected, "excluded"), actual.value);
}

function matchesGeoJson(expected: Json, actual: unknown): boolean {
    const found = typed(expected);
    if (found?.[0] === "$float")
        return typeof actual === "number" && Object.is(actual, float(found[1]));
    if (typeof expected === "number") return actual === expected;
    if (isArray(expected)) {
        return (
            Array.isArray(actual) &&
            actual.length === expected.length &&
            expected.every((item, i) => matchesGeoJson(item, actual[i]))
        );
    }
    if (isObject(expected)) {
        return (
            typeof actual === "object" &&
            actual !== null &&
            Object.entries(expected).every(([k, v]) => matchesGeoJson(v, Reflect.get(actual, k)))
        );
    }
    return actual === expected;
}

// ---- the vectors ---------------------------------------------------------------------------

const codecs: { readonly [F in Format]: CborCodec } = {
    cbor: new CborCodec({}),
    "cbor.2": new CborCodec({ version: 2 }),
};

/**
 * The reject vectors the decoder still reads, on the formats it reads them, and why. Each is
 * checked to be read, so one that starts to be refused fails until it is taken off this list.
 */
const READ: {
    readonly [name: string]: { readonly formats: readonly Format[]; readonly reason: string };
} = {
    "reject-tag-future": {
        formats: ["cbor"],
        reason: "A 2.x server, which this SDK supports, still writes futures as tag 15 on plain cbor. cbor.2 refuses it",
    },
    "reject-record-id-string-form-unknown-escape": {
        formats: ["cbor", "cbor.2"],
        reason: "A record id in its string form is SurrealQL, which the SDK holds as text and does not parse",
    },
    "reject-record-id-string-form-surrogate-escape": {
        formats: ["cbor", "cbor.2"],
        reason: "A record id in its string form is SurrealQL, which the SDK holds as text and does not parse",
    },
};

const isRead = (vector: Vector, format: Format) =>
    READ[vector.name]?.formats.includes(format) ?? false;

function decodes(codec: CborCodec, vector: Vector): boolean {
    try {
        codec.decode(unhex(vector.cbor));
        return true;
    } catch {
        return false;
    }
}

function check(codec: CborCodec, vector: Vector) {
    if (vector.kind === "reject") {
        expect(decodes(codec, vector)).toBe(false);
        return;
    }

    const decoded = codec.decode(unhex(vector.cbor));

    // The string form of a record id is SurrealQL, which the SDK leaves to the server to parse
    if (vector.name.startsWith("record-id-string-form")) {
        expect(decoded).toBeInstanceOf(StringRecordId);
        return;
    }

    expect(matches(vector.value, decoded)).toBe(true);

    if (vector.kind === "canonical") {
        expect(matches(vector.value, codec.decode(codec.encode(fromJson(vector.value))))).toBe(
            true,
        );
    }
}

function suite(format: Format, vectors: Vector[]) {
    const codec = codecs[format];
    const applicable = vectors.filter((v) => !v.formats || v.formats.includes(format));
    const enforced = applicable.filter((v) => !isRead(v, format));

    test.each(enforced.map((v) => [v.name, v] as const))("%s", (_, vector) => {
        check(codec, vector);
    });

    test("reads exactly the reject vectors on its list, and each is a vector", () => {
        const listed = applicable.filter((v) => isRead(v, format));
        expect(listed.map((v) => v.kind)).toEqual(listed.map(() => "reject"));
        expect(listed.filter((v) => decodes(codec, v)).map((v) => v.name)).toEqual(
            listed.map((v) => v.name),
        );
        expect(listed.map((v) => v.name).sort()).toEqual(
            Object.entries(READ)
                .filter(([, read]) => read.formats.includes(format))
                .map(([name]) => name)
                .sort(),
        );
    });
}

const cborVectors = load("cbor.yaml");
const cbor2Vectors = load("cbor2.yaml");

describe("decision 26: the protocol's value vectors, with no server", () => {
    describe("cbor", () => suite("cbor", cborVectors));

    describe("cbor.2", () => {
        suite("cbor.2", [...cborVectors, ...cbor2Vectors]);

        test("encodes the sized numbers exactly as the server does", () => {
            for (const vector of cbor2Vectors) {
                if (vector.kind !== "canonical") continue;
                expect([vector.name, hex(codecs["cbor.2"].encode(fromJson(vector.value)))]).toEqual(
                    [vector.name, vector.cbor],
                );
            }
        });
    });
});

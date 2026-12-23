/**
 * Typed JSON, the notation of the conformance runner, read into the values of `surrealdb`
 * and written back. The protocol's `spec/README.md` defines it.
 *
 * A value that has no typed-JSON form, or a typed key with no value class here, fails with
 * `Unrepresentable`, which the driver reports to the runner as `Unsupported`. Nothing throws.
 */

import {
    DateTime,
    Decimal,
    Duration,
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
    Table,
    U8,
    U16,
    U32,
    U64,
    Uuid,
} from "@surrealdb/effect";
import { BoundExcluded, BoundIncluded } from "@surrealdb/sqon";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

/** A value of typed JSON, as the runner writes it. */
export type Json =
    | null
    | boolean
    | number
    | string
    | ReadonlyArray<Json>
    | { readonly [key: string]: Json };

/** A value with no form on the other side. */
export class Unrepresentable extends Data.TaggedError("Unrepresentable")<{
    readonly what: string;
}> {}

/** The typed keys of `spec/README.md`. Any other `$` key is an ordinary object key. */
export const typedKeys = [
    "$none",
    "$int",
    "$float",
    "$i8",
    "$u8",
    "$i16",
    "$u16",
    "$i32",
    "$u32",
    "$u64",
    "$f16",
    "$f32",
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
] as const;
export type TypedKey = (typeof typedKeys)[number];

const isTypedKey = (key: string): key is TypedKey => typedKeys.some((typed) => typed === key);

type JsonObject = { readonly [key: string]: Json };

const isArray = (json: Json): json is ReadonlyArray<Json> => Array.isArray(json);

const isObject = (json: Json): json is JsonObject =>
    json !== null && typeof json === "object" && !Array.isArray(json);

/** The one typed key of an object, when it is a typed value. */
const typedKeyOf = (json: JsonObject): TypedKey | undefined => {
    const keys = Object.keys(json);
    const [only] = keys;
    return keys.length === 1 && only !== undefined && isTypedKey(only) ? only : undefined;
};

/** A message for a value of the wrong shape under a typed key. */
const malformed = (key: TypedKey) => new Unrepresentable({ what: `a malformed ${key}` });

const text = (key: TypedKey, json: Json): Effect.Effect<string, Unrepresentable> =>
    typeof json === "string" ? Effect.succeed(json) : Effect.fail(malformed(key));

/** A number, or the spelling of one that JSON cannot hold: NaN, the infinities and -0. */
const float = (key: TypedKey, json: Json): Effect.Effect<number, Unrepresentable> => {
    if (typeof json === "number") return Effect.succeed(json);
    if (typeof json === "string") {
        const value = json === "-0" ? -0 : Number(json);
        if (!Number.isNaN(value) || json === "NaN") return Effect.succeed(value);
    }
    return Effect.fail(malformed(key));
};

const integer = (key: TypedKey, json: Json): Effect.Effect<bigint, Unrepresentable> => {
    if (typeof json === "number" && Number.isInteger(json)) return Effect.succeed(BigInt(json));
    if (typeof json === "string" && /^-?\d+$/.test(json)) return Effect.succeed(BigInt(json));
    return Effect.fail(malformed(key));
};

const entries = (json: JsonObject): Effect.Effect<Record<string, unknown>, Unrepresentable> =>
    Effect.map(
        Effect.forEach(Object.entries(json), ([key, value]) =>
            Effect.map(fromJson(value), (read) => [key, read] as const),
        ),
        (pairs) => Object.fromEntries(pairs),
    );

const bound = (json: Json) => {
    if (json === null) return Effect.succeed(undefined);
    if (isObject(json) && "included" in json && json.included !== undefined)
        return Effect.map(fromJson(json.included), (value) => new BoundIncluded(value));
    if (isObject(json) && "excluded" in json && json.excluded !== undefined)
        return Effect.map(fromJson(json.excluded), (value) => new BoundExcluded(value));
    return Effect.fail(malformed("$range"));
};

const range = (json: Json) =>
    isObject(json) && json.start !== undefined && json.end !== undefined
        ? Effect.flatMap(bound(json.start), (start) =>
              Effect.map(bound(json.end ?? null), (end) => new Range(start, end)),
          )
        : Effect.fail(malformed("$range"));

/** GeoJSON coordinates: numbers, or `$float` for what JSON cannot hold. */
const coordinates = (json: Json): Effect.Effect<unknown, Unrepresentable> => {
    if (typeof json === "number") return Effect.succeed(json);
    if (isArray(json)) return Effect.forEach(json, coordinates);
    if (isObject(json) && json.$float !== undefined) return float("$float", json.$float);
    return Effect.fail(malformed("$geometry"));
};

const geometry = (json: Json): Effect.Effect<Geometry, Unrepresentable> => {
    if (!isObject(json) || typeof json.type !== "string")
        return Effect.fail(malformed("$geometry"));
    const { type } = json;
    if (type === "GeometryCollection")
        return Effect.flatMap(
            Effect.forEach(isArray(json.geometries) ? json.geometries : [], geometry),
            ([first, ...rest]) =>
                first === undefined
                    ? Effect.fail(new Unrepresentable({ what: "an empty geometry collection" }))
                    : Effect.succeed(new GeometryCollection([first, ...rest])),
        );
    return Effect.flatMap(coordinates(json.coordinates ?? null), (read) =>
        Effect.try({
            try: () => geometryOf(type, read),
            catch: () => malformed("$geometry"),
        }),
    );
};

/** A geometry from its GeoJSON type and coordinates, as the value classes read GeoJSON. */
const geometryOf = (type: string, coordinates: unknown): Geometry => {
    const json = { type, coordinates };
    switch (type) {
        case "Point":
            return new GeometryPoint(json as never); // type assertion: the class checks GeoJSON itself
        case "LineString":
            return new GeometryLine(json as never); // type assertion: the class checks GeoJSON itself
        case "Polygon":
            return new GeometryPolygon(json as never); // type assertion: the class checks GeoJSON itself
        case "MultiPoint":
            return new GeometryMultiPoint(json as never); // type assertion: the class checks GeoJSON itself
        case "MultiLineString":
            return new GeometryMultiLine(json as never); // type assertion: the class checks GeoJSON itself
        default:
            return new GeometryMultiPolygon(json as never); // type assertion: the class checks GeoJSON itself
    }
};

/** A record id, or a range of them, on a table. The server checks what the key may be. */
const recordOf = (table: string, id: unknown): RecordId | RecordIdRange => {
    if (id instanceof Range) return new RecordIdRange(table, id.begin, id.end);
    const key = id as never; // type assertion: any value is sent as the key, and the server checks it
    return new RecordId(table, key);
};

/** Reads typed JSON into a value of the SDK. */
export const fromJson = (json: Json | undefined): Effect.Effect<unknown, Unrepresentable> =>
    Effect.suspend((): Effect.Effect<unknown, Unrepresentable> => {
        if (json === undefined) return Effect.succeed(undefined);
        if (json === null || typeof json !== "object") return Effect.succeed(json);
        if (isArray(json)) return Effect.forEach(json, fromJson);
        const key = typedKeyOf(json);
        if (key === undefined) return entries(json);
        const inner = json[key] ?? null;
        switch (key) {
            case "$none":
                return Effect.succeed(undefined);
            case "$int":
                return integer(key, inner);
            case "$float":
                return Effect.map(float(key, inner), (n) => new Float(n));
            case "$i8":
                return Effect.map(integer(key, inner), (n) => new I8(n));
            case "$u8":
                return Effect.map(integer(key, inner), (n) => new U8(n));
            case "$i16":
                return Effect.map(integer(key, inner), (n) => new I16(n));
            case "$u16":
                return Effect.map(integer(key, inner), (n) => new U16(n));
            case "$i32":
                return Effect.map(integer(key, inner), (n) => new I32(n));
            case "$u32":
                return Effect.map(integer(key, inner), (n) => new U32(n));
            case "$u64":
                return Effect.map(integer(key, inner), (n) => new U64(n));
            case "$f16":
                return Effect.map(float(key, inner), (n) => new F16(n));
            case "$f32":
                return Effect.map(float(key, inner), (n) => new F32(n));
            case "$decimal":
                return Effect.map(text(key, inner), (value) => new Decimal(value));
            case "$string":
                return text(key, inner);
            case "$object":
                return isObject(inner) ? entries(inner) : Effect.fail(malformed(key));
            case "$array":
                return isArray(inner)
                    ? Effect.forEach(inner, fromJson)
                    : Effect.fail(malformed(key));
            case "$bytes":
                return Effect.map(text(key, inner), (hex) =>
                    Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16)),
                );
            case "$uuid":
                return Effect.map(text(key, inner), (value) => new Uuid(value));
            case "$datetime":
                return Effect.map(text(key, inner), (value) => new DateTime(value));
            case "$duration": {
                if (!isArray(inner)) return Effect.fail(malformed(key));
                const [seconds, nanos] = inner;
                return Effect.flatMap(integer(key, seconds ?? null), (s) =>
                    Effect.map(integer(key, nanos ?? 0), (ns) =>
                        Duration.nanoseconds(s * 1_000_000_000n + ns),
                    ),
                );
            }
            case "$table":
                return Effect.map(text(key, inner), (name) => new Table(name));
            case "$record": {
                if (!isObject(inner) || typeof inner.table !== "string")
                    return Effect.fail(malformed(key));
                const table = inner.table;
                return Effect.map(fromJson(inner.key), (id) => recordOf(table, id));
            }
            case "$range":
                return range(inner);
            case "$set":
                return isArray(inner)
                    ? Effect.map(Effect.forEach(inner, fromJson), (values) => new Set(values))
                    : Effect.fail(malformed(key));
            case "$file":
                return isObject(inner) &&
                    typeof inner.bucket === "string" &&
                    typeof inner.key === "string"
                    ? Effect.succeed(new FileRef(inner.bucket, inner.key))
                    : Effect.fail(malformed(key));
            case "$geometry":
                return geometry(inner);
            case "$regex":
                return Effect.fail(
                    new Unrepresentable({ what: "a regex, which has no CBOR form" }),
                );
        }
    });

const twoTo53 = 2n ** 53n;

/** GeoJSON as typed JSON: numbers, but `$float` for NaN, the infinities and -0. */
const geoJson = (value: unknown): Json => {
    if (typeof value === "number")
        return Number.isFinite(value) && !Object.is(value, -0)
            ? value
            : { $float: Object.is(value, -0) ? "-0" : String(value) };
    if (Array.isArray(value)) return value.map(geoJson);
    if (value !== null && typeof value === "object")
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, geoJson(v)]));
    return typeof value === "string" || typeof value === "boolean" || value === null ? value : null;
};

const boundJson = (value: unknown): Effect.Effect<Json, Unrepresentable> => {
    if (value instanceof BoundIncluded)
        return Effect.map(toJson(value.value), (v) => ({ included: v }));
    if (value instanceof BoundExcluded)
        return Effect.map(toJson(value.value), (v) => ({ excluded: v }));
    return Effect.succeed(null);
};

const rangeJson = (begin: unknown, end: unknown) =>
    Effect.flatMap(boundJson(begin), (start) =>
        Effect.map(boundJson(end), (finish): Json => ({ $range: { start, end: finish } })),
    );

/** RFC 3339 in UTC, with nine fractional digits when there are nanoseconds. */
const datetimeText = (value: DateTime): string => {
    const ns = value.nanoseconds;
    const fraction = ((ns % 1_000_000_000n) + 1_000_000_000n) % 1_000_000_000n;
    const seconds = (ns - fraction) / 1_000_000_000n;
    const base = new Date(Number(seconds) * 1000).toISOString().slice(0, -5);
    return `${base}${fraction === 0n ? "" : `.${fraction.toString().padStart(9, "0")}`}Z`;
};

/** A float as typed JSON spells it: a number, or text for what JSON cannot hold. */
const floatJson = (value: number): Json =>
    Number.isFinite(value) && !Object.is(value, -0)
        ? value
        : Object.is(value, -0)
          ? "-0"
          : String(value);

/** A sized number under its own key. */
const sizedJson = (value: unknown): Json | undefined => {
    if (value instanceof I8) return { $i8: value.value };
    if (value instanceof U8) return { $u8: value.value };
    if (value instanceof I16) return { $i16: value.value };
    if (value instanceof U16) return { $u16: value.value };
    if (value instanceof I32) return { $i32: value.value };
    if (value instanceof U32) return { $u32: value.value };
    if (value instanceof U64)
        return { $u64: value.value <= twoTo53 ? Number(value.value) : value.value.toString() };
    if (value instanceof F16) return { $f16: floatJson(value.value) };
    if (value instanceof F32) return { $f32: floatJson(value.value) };
    return undefined;
};

/** Writes a value of the SDK as typed JSON. */
export const toJson = (value: unknown): Effect.Effect<Json, Unrepresentable> =>
    Effect.suspend((): Effect.Effect<Json, Unrepresentable> => {
        if (value === undefined) return Effect.succeed({ $none: null });
        if (value === null || typeof value === "boolean" || typeof value === "string")
            return Effect.succeed(value);
        if (typeof value === "bigint")
            return Effect.succeed(
                value >= -twoTo53 && value <= twoTo53 ? Number(value) : { $int: value.toString() },
            );
        if (value instanceof Float) return Effect.succeed({ $float: floatJson(value.value) });
        if (typeof value === "number") {
            // JSON has no -0.
            if (Object.is(value, -0)) return Effect.succeed({ $float: "-0" });
            return Effect.succeed(
                Number.isInteger(value)
                    ? value
                    : { $float: Number.isFinite(value) ? value : String(value) },
            );
        }
        if (Array.isArray(value)) return Effect.forEach(value, toJson);
        if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
            const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
            return Effect.succeed({
                $bytes: [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
            });
        }
        if (value instanceof Set)
            return Effect.map(Effect.forEach([...value], toJson), (items) => ({ $set: items }));
        const sized = sizedJson(value);
        if (sized !== undefined) return Effect.succeed(sized);
        if (value instanceof Uuid) return Effect.succeed({ $uuid: value.toString() });
        if (value instanceof Decimal) return Effect.succeed({ $decimal: value.toString() });
        if (value instanceof DateTime) return Effect.succeed({ $datetime: datetimeText(value) });
        if (value instanceof Duration) {
            const ns = value.nanoseconds;
            const seconds = ns / 1_000_000_000n;
            return Effect.succeed({
                $duration: [
                    seconds <= twoTo53 ? Number(seconds) : seconds.toString(),
                    Number(ns % 1_000_000_000n),
                ],
            });
        }
        if (value instanceof Table) return Effect.succeed({ $table: value.name });
        if (value instanceof RecordId)
            return Effect.map(toJson(value.id), (key) => ({
                $record: { table: value.table.name, key },
            }));
        if (value instanceof RecordIdRange)
            return Effect.map(rangeJson(value.begin, value.end), (key) => ({
                $record: { table: value.table.name, key },
            }));
        if (value instanceof Range) return rangeJson(value.begin, value.end);
        if (value instanceof FileRef)
            return Effect.succeed({ $file: { bucket: value.bucket, key: value.key } });
        if (value instanceof Geometry)
            return Effect.succeed({ $geometry: geoJson(value.toJSON()) });
        if (value instanceof Date) return toJson(new DateTime(value));
        if (typeof value === "object")
            return Effect.map(
                Effect.forEach(Object.entries(value), ([key, item]) =>
                    Effect.map(toJson(item), (json) => [key, json] as const),
                ),
                (pairs): Json => {
                    const object = Object.fromEntries(pairs);
                    return typedKeyOf(object) === undefined ? object : { $object: object };
                },
            );
        return Effect.fail(new Unrepresentable({ what: `a ${typeof value}` }));
    });

import { Tagged } from "@surrealdb/cbor";
import { type WireRejection, WireValueError } from "../../errors.ts";
import { fromBase64Url, toBase64Url } from "../../internal/base64.ts";
import type { CodecOptions, ValueCodec } from "../../types/codec.ts";
import { BoundExcluded, BoundIncluded } from "../../utils/range.ts";
import {
    BigDecimal,
    DateTime,
    Decimal,
    Duration,
    F16,
    F32,
    FileRef,
    Future,
    Geometry,
    I8,
    I16,
    I32,
    Interval,
    PlainDate,
    PlainTime,
    Range,
    RecordId,
    RecordIdRange,
    type RecordIdValue,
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
} from "../../value/index.ts";
import type { SizedNumberKind } from "../../value/sized.ts";
import { datetimeInRange } from "../cbor/checks.ts";
import { isWellFormed, locate } from "../wire.ts";
import {
    createBigDecimal,
    createBoundExcluded,
    createBoundIncluded,
    createBytes,
    createDate,
    createDatetime,
    createDecimal,
    createDuration,
    createFile,
    createFuture,
    createGeometry,
    createInterval,
    createNone,
    createObject,
    createRange,
    createRecordId,
    createRegex,
    createSet,
    createSized,
    createStringRecordId,
    createTable,
    createTime,
    createTimestamp,
    createUuid,
    isBigDecimal,
    isBoundExcluded,
    isBoundIncluded,
    isBytes,
    isDate,
    isDatetime,
    isDecimal,
    isDuration,
    isFile,
    isFuture,
    isGeometry,
    isInterval,
    isNone,
    isObject,
    isRange,
    isRecordId,
    isRegex,
    isSet,
    isStringRecordId,
    isTable,
    isTime,
    isTimestamp,
    isUuid,
    sizedKind,
} from "./values.ts";

// A function rather than a map, as the sized number classes import this module
const sizedClass = (kind: SizedNumberKind): (new (value: never) => SizedNumber) =>
    ({ i8: I8, u8: U8, i16: I16, u16: U16, i32: I32, u32: U32, u64: U64, f16: F16, f32: F32 })[
        kind
    ];

/**
 * A refusal of the strict wire check on its way up from the offender. Each container it passes
 * adds its step, so a value that is sent pays for no path, and the error is made once, at the
 * root. It never leaves the codec.
 */
class Refusal {
    /** The steps from the offender up to the root */
    readonly steps: (string | number)[] = [];

    /**
     * @param reason The rule broken
     * @param detail What the value was, where the rule alone does not say
     * @param repeats For a cycle, how deep the container it repeats is
     */
    constructor(
        readonly reason: WireRejection,
        readonly detail?: string,
        readonly repeats?: number,
    ) {}

    toError(): WireValueError {
        const path = [...this.steps].reverse();
        if (this.repeats === undefined) return new WireValueError(this.reason, path, this.detail);
        const first = new WireValueError("cycle", path.slice(0, this.repeats)).at;
        return new WireValueError("cycle", path, `it is the value at ${first}`);
    }
}

/** Mark `container` as above what is written next, unless it is above already: a cycle */
function enter(container: object, above: Map<object, number>, depth: number): void {
    const repeats = above.get(container);
    if (repeats !== undefined) throw new Refusal("cycle", undefined, repeats);
    above.set(container, depth);
}

/** `value`, when UTF-8 can carry it */
function text(value: string): string {
    if (isWellFormed(value)) return value;
    throw new Refusal("lone-surrogate");
}

/** A datetime's text, when the server holds it */
function datetime(value: DateTime): string {
    if (datetimeInRange(value.toCompact()[0])) return value.toISOString();
    throw new Refusal("out-of-range", value.toISOString());
}

/**
 * The containers of a value as the encoder steps through them, for `locate`, and every other
 * value as a leaf: a set is its members at their indices, a record id its key, with no step of
 * its own, as the encoder reports them. `locate` then finds only a cycle.
 */
function containers(value: unknown): unknown {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
    if (value instanceof Set) return new Tagged(0, [...value]);
    if (value instanceof RecordId) return new Tagged(0, value.id);
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null ? value : 0;
}

/** The name of the class `value` is an instance of, for the message */
function classOf(value: object): string {
    // A type assertion at a boundary: any object may have a constructor, and its name is read
    // only to be checked
    const name = (value as { constructor?: { name?: unknown } }).constructor?.name;
    return typeof name === "string" && name !== "" ? name : "an anonymous class";
}

/**
 * A codec for encoding and decoding SurrealQL values using the SQON Json format.
 */
export class JsonCodec implements ValueCodec<unknown> {
    /**
     * The default JsonCodec instance.
     */
    static readonly DEFAULT: JsonCodec = new JsonCodec({});

    #options: CodecOptions;

    constructor(options: CodecOptions) {
        this.#options = options;
    }

    /**
     * Encode a value tree to a SQON-J structure (JSON-safe plain object tree).
     *
     * What JSON cannot carry is refused before anything is returned, with a `WireValueError` that
     * gives the path to it: the rules of the CBOR codec's strict check, and `NaN` and the
     * infinities, which JSON text has no form for. A bigint is left as it is, for a writer that
     * puts it in the text as the integer it is; `JSON.stringify` cannot.
     */
    encode<T>(data: T): unknown {
        try {
            return this.#serialize(data, new Map(), 0);
        } catch (error) {
            if (error instanceof Refusal) throw error.toError();
            // A cycle that starts deeper than the stack reaches is found by a walk with a stack
            // of its own; anything else that overflows is thrown as it was
            if (error instanceof RangeError) throw locate(data, containers) ?? error;
            throw error;
        }
    }

    /**
     * Decode a SQON-J structure back to value instances.
     */
    decode<T>(data: unknown): T {
        return this.#deserialize(data) as T;
    }

    /**
     * `input` as SQON-J.
     *
     * @param above The containers between the root and `input`, each with how deep it is, so
     *   that a value which contains itself is refused rather than overflow the stack
     * @param depth How many steps `input` is below the root
     */
    #serialize(input: unknown, above: Map<object, number>, depth: number): unknown {
        const value = this.#encodeValue(input);
        const wasEncoded = value !== input;

        switch (typeof value) {
            case "string":
                return text(value);
            case "number":
                if (Number.isFinite(value)) return value;
                throw new Refusal("non-finite", String(value));
            case "boolean":
            case "bigint":
                return value;
            case "undefined":
                return createNone();
            case "symbol":
                throw new Refusal("symbol", String(value));
            case "function":
                throw new Refusal("function", value.name || undefined);
        }
        // Null; the switch has written every other kind that is not an object
        if (typeof value !== "object" || value === null) return value;

        if (value instanceof Date) {
            return createDatetime(datetime(new DateTime(value)));
        }
        if (value instanceof DateTime) {
            return createDatetime(datetime(value));
        }
        if (value instanceof Decimal) {
            return createDecimal(value.toString());
        }
        if (value instanceof Duration) {
            return createDuration(value.toString());
        }
        if (value instanceof Uuid) {
            return createUuid(value.toString());
        }
        if (value instanceof RecordId) {
            return createRecordId(text(value.table.name), this.#serialize(value.id, above, depth));
        }
        if (value instanceof StringRecordId) {
            return createStringRecordId(text(value.toString()));
        }
        if (value instanceof RecordIdRange) {
            return createRecordId(
                text(value.table.name),
                createRange(
                    this.#encodeBound(value.begin, above, depth),
                    this.#encodeBound(value.end, above, depth),
                ),
            );
        }
        if (value instanceof Table) {
            return createTable(text(value.name));
        }
        if (value instanceof Range) {
            return createRange(
                this.#encodeBound(value.begin, above, depth),
                this.#encodeBound(value.end, above, depth),
            );
        }
        if (value instanceof FileRef) {
            return createFile(text(value.bucket), text(value.key));
        }
        if (value instanceof Future) {
            return createFuture(text(value.body));
        }
        if (value instanceof Uint8Array) {
            return createBytes(toBase64Url(value));
        }
        if (value instanceof ArrayBuffer) {
            // CBOR carries an ArrayBuffer as bytes, and so does JSON, where 2.x wrote `{}`
            return createBytes(toBase64Url(new Uint8Array(value)));
        }
        if (value instanceof Geometry) {
            return createGeometry(value.toJSON());
        }
        if (value instanceof PlainDate) {
            return createDate(value.toString());
        }
        if (value instanceof PlainTime) {
            return createTime(value.toString());
        }
        if (value instanceof Timestamp) {
            return createTimestamp(value.toString());
        }
        if (value instanceof Interval) {
            return createInterval(value.months, value.days, value.micros.toString());
        }
        if (value instanceof BigDecimal) {
            return createBigDecimal(value.toString());
        }
        if (value instanceof Regex) {
            return createRegex(text(value.pattern));
        }
        if (value instanceof SizedNumber) {
            return createSized(value.kind, this.#encodeSized(value.value));
        }
        if (value instanceof Set) {
            return createSet(this.#serializeItems([...value], value, above, depth));
        }
        if (Array.isArray(value)) {
            return this.#serializeItems(value, value, above, depth);
        }
        if (value instanceof Map) {
            throw new Refusal("map");
        }

        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) {
            throw new Refusal("instance", classOf(value));
        }

        // A type assertion at a boundary: a plain object is a record of its own string keys
        const obj = value as Record<string, unknown>;
        const symbols = Object.getOwnPropertySymbols(obj);
        if (symbols.length > 0) throw new Refusal("symbol-key", String(symbols[0]));

        const result: Record<string, unknown> = {};
        let escaped = false;
        enter(obj, above, depth);
        let key = "";
        try {
            for (key of Object.keys(obj)) {
                if (!isWellFormed(key)) throw new Refusal("lone-surrogate", "in a key");
                const encoded = this.#serialize(obj[key], above, depth + 1);
                if (key === "__proto__") {
                    // A key named `__proto__` is a key: assigning it would set the prototype
                    Object.defineProperty(result, key, {
                        value: encoded,
                        enumerable: true,
                        writable: true,
                        configurable: true,
                    });
                } else {
                    result[key] = encoded;
                }
                if (!wasEncoded && key[0] === "$") escaped = true;
            }
        } catch (error) {
            if (error instanceof Refusal) error.steps.push(key);
            throw error;
        } finally {
            above.delete(obj);
        }

        return escaped ? createObject(result) : result;
    }

    /** The members of an array or a set, each at its index */
    #serializeItems(
        items: readonly unknown[],
        container: object,
        above: Map<object, number>,
        depth: number,
    ): unknown[] {
        enter(container, above, depth);
        const out: unknown[] = new Array(items.length);
        let i = 0;
        try {
            for (; i < items.length; i++) out[i] = this.#serialize(items[i], above, depth + 1);
        } catch (error) {
            if (error instanceof Refusal) error.steps.push(i);
            throw error;
        } finally {
            above.delete(container);
        }
        return out;
    }

    /** A number within ±2^53 as itself, and anything JSON cannot hold as a string */
    #encodeSized(value: number | bigint): number | string {
        if (typeof value === "bigint") {
            return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
        }
        if (Object.is(value, -0)) {
            return "-0";
        }
        return Number.isFinite(value) ? value : String(value);
    }

    #encodeBound(bound: unknown, above: Map<object, number>, depth: number): unknown {
        if (bound instanceof BoundIncluded) {
            return createBoundIncluded(this.#serialize(bound.value, above, depth));
        }
        if (bound instanceof BoundExcluded) {
            return createBoundExcluded(this.#serialize(bound.value, above, depth));
        }

        return null;
    }

    #deserialize(input: unknown): unknown {
        if (this.#isDecodePrimitive(input)) {
            return this.#decodeValue(input);
        }

        if (Array.isArray(input)) {
            return this.#decodeValue(input.map((v) => this.#deserialize(v)));
        }

        const obj = input as Record<string, unknown>;

        if (isObject(obj)) {
            return Object.fromEntries(
                Object.entries(obj.$object)
                    // A field that is NONE stays, as undefined: it is not an absent key
                    .map(([k, v]) => [k, this.#deserialize(v)]),
            );
        }
        if (isNone(obj)) {
            return this.#decodeValue(undefined);
        }
        if (isDatetime(obj)) {
            return this.#decodeValue(this.#resolveSpecDate(obj.$datetime));
        }
        if (isDecimal(obj)) {
            return this.#decodeValue(new Decimal(obj.$decimal));
        }
        if (isDuration(obj)) {
            return this.#decodeValue(new Duration(obj.$duration));
        }
        if (isUuid(obj)) {
            return this.#decodeValue(new Uuid(obj.$uuid));
        }
        if (isRecordId(obj)) {
            const id = this.#deserialize(obj.$recordId.id);
            if (id instanceof Range) {
                return this.#decodeValue(new RecordIdRange(obj.$recordId.tb, id.begin, id.end));
            }
            return this.#decodeValue(new RecordId(obj.$recordId.tb, id as RecordIdValue));
        }
        if (isStringRecordId(obj)) {
            return this.#decodeValue(new StringRecordId(obj.$recordIdString));
        }
        if (isTable(obj)) {
            return this.#decodeValue(new Table(obj.$table));
        }
        if (isGeometry(obj)) {
            return this.#decodeValue(Geometry.fromJSON(obj.$geometry));
        }
        if (isSet(obj)) {
            return this.#decodeValue(new Set(obj.$set.map((v: unknown) => this.#deserialize(v))));
        }
        if (isFile(obj)) {
            return this.#decodeValue(new FileRef(obj.$file.bucket, obj.$file.key));
        }
        if (isRange(obj)) {
            return this.#decodeValue(
                new Range(this.#decodeBound(obj.$range.begin), this.#decodeBound(obj.$range.end)),
            );
        }
        if (isBytes(obj)) {
            return this.#decodeValue(fromBase64Url(obj.$bytes));
        }
        if (isFuture(obj)) {
            return this.#decodeValue(new Future(obj.$future));
        }

        if (isDate(obj)) {
            return this.#decodeValue(new PlainDate(obj.$date));
        }
        if (isTime(obj)) {
            return this.#decodeValue(new PlainTime(obj.$time));
        }
        if (isTimestamp(obj)) {
            return this.#decodeValue(new Timestamp(obj.$timestamp));
        }
        if (isInterval(obj)) {
            const { months, days, micros } = obj.$interval;
            return this.#decodeValue(new Interval([months, days, BigInt(micros)]));
        }
        if (isBigDecimal(obj)) {
            return this.#decodeValue(new BigDecimal(obj.$bigdecimal));
        }
        if (isRegex(obj)) {
            return this.#decodeValue(new Regex(obj.$regex));
        }

        const kind = sizedKind(obj);
        if (kind) {
            const arg = obj[`$${kind}`] as number | string;
            const value = kind === "u64" ? BigInt(arg) : arg === "-0" ? -0 : Number(arg);
            return this.#decodeValue(new (sizedClass(kind))(value as never));
        }

        return this.#decodeValue(
            Object.fromEntries(
                Object.entries(obj)
                    // A field that is NONE stays, as undefined: it is not an absent key
                    .map(([k, v]) => [k, this.#deserialize(v)]),
            ),
        );
    }

    #decodeBound(input: unknown): BoundIncluded<unknown> | BoundExcluded<unknown> | undefined {
        if (this.#isDecodePrimitive(input)) {
            return undefined;
        }

        const obj = input as Record<string, unknown>;

        if (isBoundIncluded(obj)) {
            return new BoundIncluded(this.#deserialize(obj.$boundIncluded));
        }
        if (isBoundExcluded(obj)) {
            return new BoundExcluded(this.#deserialize(obj.$boundExcluded));
        }

        return undefined;
    }

    #isDecodePrimitive(value: unknown): boolean {
        return value === null || value === undefined || typeof value !== "object";
    }

    #resolveSpecDate(v: string): unknown {
        // Read by the server's rule either way, which `new Date` is not
        return this.#options.useNativeDates ? new DateTime(v).toDate() : new DateTime(v);
    }

    #encodeValue(v: unknown): unknown {
        return this.#options.valueEncodeVisitor ? this.#options.valueEncodeVisitor(v) : v;
    }

    #decodeValue(v: unknown): unknown {
        return this.#options.valueDecodeVisitor ? this.#options.valueDecodeVisitor(v) : v;
    }
}

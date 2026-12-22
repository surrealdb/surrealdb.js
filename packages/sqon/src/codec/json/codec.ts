import { type WireRejection, WireValueError } from "../../errors.ts";
import { fromBase64Url, toBase64Url } from "../../internal/base64.ts";
import type { CodecOptions, ValueCodec } from "../../types/codec.ts";
import { BoundExcluded, BoundIncluded } from "../../utils/range.ts";
import { BigDecimal } from "../../value/big-decimal.ts";
import { DateTime } from "../../value/datetime.ts";
import { Decimal } from "../../value/decimal.ts";
import { Duration } from "../../value/duration.ts";
import { FileRef } from "../../value/file.ts";
import { Future } from "../../value/future.ts";
import { Geometry } from "../../value/geometry.ts";
import { Interval } from "../../value/interval.ts";
import { PlainDate } from "../../value/plain-date.ts";
import { PlainTime } from "../../value/plain-time.ts";
import { Range } from "../../value/range.ts";
import { RecordId, type RecordIdValue } from "../../value/record-id.ts";
import { RecordIdRange } from "../../value/record-id-range.ts";
import { Regex } from "../../value/regex.ts";
import {
    F16,
    F32,
    I8,
    I16,
    I32,
    SizedNumber,
    type SizedNumberKind,
    U8,
    U16,
    U32,
    U64,
} from "../../value/sized.ts";
import { StringRecordId } from "../../value/string-record-id.ts";
import { Table } from "../../value/table.ts";
import { Timestamp } from "../../value/timestamp.ts";
import { Uuid } from "../../value/uuid.ts";
import { datetimeInRange } from "../cbor/checks.ts";
import { isWellFormed } from "../wire.ts";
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
 * A refusal of the strict wire check on its way up from the offender. Each container it is in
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

/** What `#write` gives for a container, whose result comes once its members are written */
const OPENED: unique symbol = Symbol("opened");

/** What `#advance` gives for a container whose members are all written */
const DONE: unique symbol = Symbol("done");

/**
 * A container being written, one member at a time. The members are written by a loop with a
 * stack of these, not by a call for each level, so a value nested a hundred thousand deep costs
 * no call stack, and a cycle is placed however deep it starts.
 */
type Frame =
    /** An array, or a set, whose members are at their indices */
    | {
          readonly kind: "items";
          readonly container: object;
          readonly items: readonly unknown[];
          readonly out: unknown[];
          readonly isSet: boolean;
          /** How deep the members are */
          readonly depth: number;
          /** The index of the member being written */
          step: number;
      }
    /** A plain object, whose members are at its keys */
    | {
          readonly kind: "object";
          readonly container: Record<string, unknown>;
          readonly keys: readonly string[];
          readonly out: Record<string, unknown>;
          /** Whether a key that starts with `$` makes it an escaped object */
          readonly escapes: boolean;
          escaped: boolean;
          readonly depth: number;
          index: number;
          /** The key of the member being written */
          step: string;
      }
    /** A record id, whose key is its one member and no step of its own */
    | {
          readonly kind: "record";
          readonly table: string;
          readonly id: unknown;
          readonly depth: number;
          taken: boolean;
          out: unknown;
          readonly step: undefined;
      }
    /** A range, or a record id range, whose bounds are its members and no steps of their own */
    | {
          readonly kind: "range";
          /** The table of a record id range */
          readonly table: string | undefined;
          readonly bounds: readonly [unknown, unknown];
          readonly out: [unknown, unknown];
          readonly depth: number;
          index: number;
          readonly step: undefined;
      };

/** The frame of an array or a set, whose members are one step deeper than it */
function members(
    container: object,
    items: readonly unknown[],
    isSet: boolean,
    depth: number,
): Frame {
    const out: unknown[] = new Array(items.length);
    return { kind: "items", container, items, out, isSet, depth: depth + 1, step: -1 };
}

/** The frame of a range, or of a record id range of `table`, whose bounds are as deep as it */
function range(table: string | undefined, begin: unknown, end: unknown, depth: number): Frame {
    return {
        kind: "range",
        table,
        bounds: [begin, end],
        out: [null, null],
        depth,
        index: -1,
        step: undefined,
    };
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
        // The containers between the root and what is written, each with how deep it is, so
        // that a value which contains itself is refused
        const above = new Map<object, number>();
        const frames: Frame[] = [];
        try {
            let result = this.#write(data, 0, above, frames);
            for (;;) {
                const frame = frames[frames.length - 1];
                if (frame === undefined) return result;
                // A container just opened has no member written yet
                if (result !== OPENED) this.#accept(frame, result);
                const member = this.#advance(frame);
                if (member === DONE) {
                    frames.pop();
                    if (frame.kind === "items" || frame.kind === "object") {
                        above.delete(frame.container);
                    }
                    result = this.#close(frame);
                } else {
                    result = this.#write(member, frame.depth, above, frames);
                }
            }
        } catch (error) {
            if (!(error instanceof Refusal)) throw error;
            // The steps from the offender up to the root
            for (let i = frames.length - 1; i >= 0; i--) {
                const step = frames[i]?.step;
                if (step !== undefined) error.steps.push(step);
            }
            throw error.toError();
        }
    }

    /**
     * Decode a SQON-J structure back to value instances.
     */
    decode<T>(data: unknown): T {
        return this.#deserialize(data) as T;
    }

    /**
     * `input` as SQON-J, when it is a leaf; or, when it is a container, `OPENED`, with a frame
     * for it pushed on `frames`, whose members the loop of `encode` then writes.
     *
     * @param depth How many steps `input` is below the root
     * @param above The containers between the root and `input`, each with how deep it is, so
     *   that a value which contains itself is refused
     * @param frames The containers being written, the innermost last
     */
    #write(
        input: unknown,
        depth: number,
        above: Map<object, number>,
        frames: Frame[],
    ): unknown | typeof OPENED {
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
            const table = text(value.table.name);
            frames.push({
                kind: "record",
                table,
                id: value.id,
                depth,
                taken: false,
                out: undefined,
                step: undefined,
            });
            return OPENED;
        }
        if (value instanceof StringRecordId) {
            return createStringRecordId(text(value.toString()));
        }
        if (value instanceof RecordIdRange) {
            const table = text(value.table.name);
            frames.push(range(table, value.begin, value.end, depth));
            return OPENED;
        }
        if (value instanceof Table) {
            return createTable(text(value.name));
        }
        if (value instanceof Range) {
            frames.push(range(undefined, value.begin, value.end, depth));
            return OPENED;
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
            const items = [...value];
            enter(value, above, depth);
            frames.push(members(value, items, true, depth));
            return OPENED;
        }
        if (Array.isArray(value)) {
            enter(value, above, depth);
            frames.push(members(value, value, false, depth));
            return OPENED;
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

        enter(obj, above, depth);
        frames.push({
            kind: "object",
            container: obj,
            keys: Object.keys(obj),
            out: {},
            escapes: !wasEncoded,
            escaped: false,
            depth: depth + 1,
            index: -1,
            step: "",
        });
        return OPENED;
    }

    /** Take `result`, the member of `frame` just written */
    #accept(frame: Frame, result: unknown): void {
        switch (frame.kind) {
            case "items":
                frame.out[frame.step] = result;
                return;
            case "object": {
                const key = frame.step;
                if (key === "__proto__") {
                    // A key named `__proto__` is a key: assigning it would set the prototype
                    Object.defineProperty(frame.out, key, {
                        value: result,
                        enumerable: true,
                        writable: true,
                        configurable: true,
                    });
                } else {
                    frame.out[key] = result;
                }
                if (frame.escapes && key[0] === "$") frame.escaped = true;
                return;
            }
            case "record":
                frame.out = result;
                return;
            case "range":
                frame.out[frame.index] =
                    frame.bounds[frame.index] instanceof BoundIncluded
                        ? createBoundIncluded(result)
                        : createBoundExcluded(result);
                return;
        }
    }

    /** The next member of `frame` to write, or `DONE` when every one is written */
    #advance(frame: Frame): unknown | typeof DONE {
        switch (frame.kind) {
            case "items":
                frame.step++;
                return frame.step < frame.items.length ? frame.items[frame.step] : DONE;
            case "object": {
                frame.index++;
                const key = frame.keys[frame.index];
                if (key === undefined) return DONE;
                frame.step = key;
                if (!isWellFormed(key)) throw new Refusal("lone-surrogate", "in a key");
                return frame.container[key];
            }
            case "record":
                if (frame.taken) return DONE;
                frame.taken = true;
                return frame.id;
            case "range":
                for (frame.index++; frame.index < 2; frame.index++) {
                    const bound = frame.bounds[frame.index];
                    if (bound instanceof BoundIncluded || bound instanceof BoundExcluded) {
                        return bound.value;
                    }
                    // What is not a bound is no bound
                    frame.out[frame.index] = null;
                }
                return DONE;
        }
    }

    /** `frame` as SQON-J, once every member of it is written */
    #close(frame: Frame): unknown {
        switch (frame.kind) {
            case "items":
                return frame.isSet ? createSet(frame.out) : frame.out;
            case "object":
                return frame.escaped ? createObject(frame.out) : frame.out;
            case "record":
                return createRecordId(frame.table, frame.out);
            case "range": {
                const value = createRange(frame.out[0], frame.out[1]);
                return frame.table === undefined ? value : createRecordId(frame.table, value);
            }
        }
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

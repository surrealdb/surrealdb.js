import { type Bound, BoundExcluded, BoundIncluded } from "../utils/range.ts";
import type { RecordIdValue } from "../value/record-id.ts";
import { Table } from "../value/table.ts";
import { Uuid } from "../value/uuid.ts";

const MIN_I64 = -(2n ** 63n);
const MAX_I64 = 2n ** 63n - 1n;

/**
 * Whether `num` can be a record id key: the server's number keys are integers of `i64`. Its
 * text reads digits past them as a string key, and it refuses a fraction, `NaN` and the
 * infinities.
 */
export function isRecordIdNumber(num: number | bigint): boolean {
    if (typeof num === "bigint") return num >= MIN_I64 && num <= MAX_I64;
    // Every safe integer is within i64, which is nearly every key, so only the rest are widened
    if (Number.isSafeInteger(num)) return true;
    if (!Number.isInteger(num)) return false;
    const whole = BigInt(num);
    return whole >= MIN_I64 && whole <= MAX_I64;
}

/** Whether `v` can be the key of a record id: a number only when `isRecordIdNumber` says so */
export function isValidIdPart(v: unknown): v is RecordIdValue {
    if (v instanceof Uuid) return true;

    switch (typeof v) {
        case "string":
            return true;
        case "number":
        case "bigint":
            return isRecordIdNumber(v);
        case "object":
            if (v === null) return false;
            if (Array.isArray(v)) return true;
            return isPlainObject(v);
        default:
            return false;
    }
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
    if (v === null || typeof v !== "object") return false;
    const proto = Object.getPrototypeOf(v);
    return proto === null || proto === Object.prototype;
}

export function isValidIdBound(bound: unknown): bound is Bound<RecordIdValue> {
    return bound instanceof BoundIncluded || bound instanceof BoundExcluded
        ? isValidIdPart(bound.value)
        : true;
}

export function isValidTable(tb: unknown): tb is string | Table {
    return tb instanceof Table || typeof tb === "string";
}

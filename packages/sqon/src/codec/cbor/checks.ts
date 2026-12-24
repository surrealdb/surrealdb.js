/**
 * The shapes the protocol gives the content of a tag, checked as the tag is read. A tag whose
 * content has another shape is refused, rather than read as some other value: a datetime of
 * one element as the epoch, a negative fraction as the second below, a decimal past 96 bits as
 * a number the server cannot hold.
 */
import {
    InvalidDateError,
    InvalidDecimalError,
    InvalidDurationError,
    UnsupportedValueError,
} from "../../errors.ts";

/** The first and last seconds chrono holds: -262143-01-01T00:00:00Z and +262142-12-31T23:59:59Z */
const DATETIME_MIN = -8_334_601_228_800n;
const DATETIME_MAX = 8_210_266_876_799n;

/**
 * Nanoseconds a datetime may carry past its second. Chrono carries a leap second as a fraction
 * past a billion, so up to two billion, as the shaped codec reads it.
 */
const DATETIME_NANOS_LIMIT = 2_000_000_000n;

const NANOS_PER_SECOND = 1_000_000_000n;

/** The largest mantissa of a decimal, 2^96 - 1, and its most fractional digits */
const DECIMAL_MANTISSA_MAX = 2n ** 96n - 1n;
const DECIMAL_SCALE_MAX = 28;

const DECIMAL_WIRE_TEXT = /^-?(\d+)(?:\.(\d+))?$/;

const isInteger = (value: unknown): value is number | bigint =>
    typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value));

/** A datetime's `[seconds, nanoseconds]`, within what chrono holds */
/** Whether a datetime of `seconds` is one the server holds */
export const datetimeInRange = (seconds: bigint): boolean =>
    seconds >= DATETIME_MIN && seconds <= DATETIME_MAX;

export function compactDatetime(value: unknown): [bigint, bigint] {
    if (!Array.isArray(value) || value.length !== 2 || !value.every(isInteger)) {
        throw new InvalidDateError("CBOR tag 12 (datetime) must hold two integers");
    }
    const seconds = BigInt(value[0]);
    const nanos = BigInt(value[1]);
    if (nanos < 0n || nanos >= DATETIME_NANOS_LIMIT) {
        throw new InvalidDateError(`A datetime's nanoseconds are out of range: ${nanos}`);
    }
    if (!datetimeInRange(seconds)) {
        throw new InvalidDateError(
            `A datetime of ${seconds} seconds is outside what the server holds`,
        );
    }
    return [seconds, nanos];
}

/** A duration's `[seconds, nanoseconds]`, `[seconds]` or `[]`, with no carried fraction */
export function compactDuration(value: unknown): [bigint, bigint] {
    if (!Array.isArray(value) || value.length > 2 || !value.every(isInteger)) {
        throw new InvalidDurationError("CBOR tag 14 (duration) must hold at most two integers");
    }
    const seconds = BigInt(value[0] ?? 0);
    const nanos = BigInt(value[1] ?? 0);
    if (nanos < 0n || nanos >= NANOS_PER_SECOND) {
        throw new InvalidDurationError(`A duration's nanoseconds are out of range: ${nanos}`);
    }
    // The constructor refuses negative seconds, and seconds past a u64
    return [seconds, nanos];
}

/** A decimal's text, within the 96 bits and 28 places the server holds */
export function wireDecimal(value: unknown): string {
    if (typeof value !== "string") {
        throw new InvalidDecimalError("CBOR tag 10 (decimal) must hold text");
    }
    const parts = DECIMAL_WIRE_TEXT.exec(value);
    // Other text is left to the constructor, which refuses what is not a number
    if (!parts) return value;
    const [, whole = "", fraction = ""] = parts;
    if (fraction.length > DECIMAL_SCALE_MAX) {
        throw new InvalidDecimalError(
            `A decimal has at most ${DECIMAL_SCALE_MAX} places: ${value}`,
        );
    }
    if (BigInt(whole + fraction) > DECIMAL_MANTISSA_MAX) {
        throw new InvalidDecimalError(`A decimal's mantissa is past 96 bits: ${value}`);
    }
    return value;
}

/** Whether the content of `tag` holds two items; it is refused when it does not */
export function pair(tag: number, value: unknown): true {
    if (!Array.isArray(value) || value.length !== 2) {
        throw new UnsupportedValueError(`CBOR tag ${tag} must hold two items`);
    }
    return true;
}

/** A point's two coordinates */
export function point(value: unknown): [number, number] {
    if (
        !Array.isArray(value) ||
        value.length !== 2 ||
        !value.every((coordinate) => typeof coordinate === "number")
    ) {
        throw new UnsupportedValueError("CBOR tag 88 (point) must hold two numbers");
    }
    return [value[0], value[1]];
}

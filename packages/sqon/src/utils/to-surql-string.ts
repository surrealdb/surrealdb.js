import { isPlainObject } from "../internal/validation.ts";
import { BigDecimal } from "../value/big-decimal.ts";
import { DateTime } from "../value/datetime.ts";
import { Decimal } from "../value/decimal.ts";
import { Duration } from "../value/duration.ts";
import { FileRef } from "../value/file.ts";
import { checkFloat, Float, floatValue } from "../value/float.ts";
import { Future } from "../value/future.ts";
import { Geometry } from "../value/geometry.ts";
import { Interval } from "../value/interval.ts";
import { PlainDate } from "../value/plain-date.ts";
import { PlainTime } from "../value/plain-time.ts";
import { Range } from "../value/range.ts";
import { RecordId } from "../value/record-id.ts";
import { Regex } from "../value/regex.ts";
import { SizedNumber } from "../value/sized.ts";
import { StringRecordId } from "../value/string-record-id.ts";
import { Table } from "../value/table.ts";
import { Timestamp } from "../value/timestamp.ts";
import { Uuid } from "../value/uuid.ts";

/**
 * Recursively convert any supported SurrealQL value into a string representation.
 *
 * @param input The input value
 * @returns Stringified SurrealQL representation
 */
export function toSurqlString(input: unknown): string {
    return write(input, toSurqlString);
}

/** The record key parser reads a nested native record as table:key, not as an r-string. */
export function keyComponent(input: unknown): string {
    return input instanceof RecordId ? input.toString() : write(input, keyComponent);
}

function write(input: unknown, component: (value: unknown) => string): string {
    if (typeof input === "string") return `s${JSON.stringify(input)}`;
    if (input === null) return "NULL";
    if (input === undefined) return "NONE";

    if (typeof input === "object") {
        checkFloat(input);
        if (input instanceof Uuid) return `u${JSON.stringify(input.toString())}`;
        if (input instanceof Date || input instanceof DateTime)
            return `d${JSON.stringify(input.toISOString())}`;
        if (input instanceof RecordId) {
            // A compound key already quotes its values. An enclosing r-string on 2.x
            // misreads those quotes, so write the native record literal directly.
            const key = input.id;
            const text = input.toString();
            return Array.isArray(key) || isPlainObject(key) ? text : `r${JSON.stringify(text)}`;
        }
        if (input instanceof StringRecordId) return `r${JSON.stringify(input.toString())}`;
        if (input instanceof FileRef) return `f${JSON.stringify(input.toString())}`;

        if (input instanceof Geometry) return toSurqlString(input.toJSON());

        if (input instanceof Float) {
            const value = floatValue(input);
            if (Object.is(value, -0)) return "-0f";
            return Number.isFinite(value) ? `${value}f` : String(value);
        }
        if (input instanceof Decimal) return `${input.toJSON()}dec`;
        if (input instanceof BigDecimal) return `${input.toString()}bigdec`;

        // SurrealDB 4.0's temporal literals, as the server writes them
        if (input instanceof PlainDate) return `pd${JSON.stringify(input.toString())}`;
        if (input instanceof PlainTime) return `pt${JSON.stringify(input.toString())}`;
        if (input instanceof Timestamp) return `ts${JSON.stringify(input.toString())}`;
        if (input instanceof Interval) return `ivl${JSON.stringify(input.toString())}`;
        if (input instanceof Regex) return input.toString();

        // SurrealDB 4.0's literals: 5u8, 1.5f32, and a cast for what has no literal
        if (input instanceof SizedNumber) {
            const value = input.value;
            if (typeof value === "number" && (!Number.isFinite(value) || Object.is(value, -0))) {
                return `<${input.kind}>${Object.is(value, -0) ? "-0.0" : value}`;
            }
            return `${value}${input.kind}`;
        }

        if (
            input instanceof Duration ||
            input instanceof Future ||
            input instanceof Range ||
            input instanceof Table
        ) {
            return input.toString();
        }

        switch (Object.getPrototypeOf(input)) {
            case null:
            case Object.prototype: {
                let output = "{ ";
                const entries = Object.entries(input as object);
                for (const [i, [k, v]] of entries.entries()) {
                    output += `${JSON.stringify(k)}: ${component(v)}`;
                    if (i < entries.length - 1) output += ", ";
                }
                output += " }";
                return output;
            }
            case Map.prototype: {
                let output = "{ ";
                const entries = Array.from((input as Map<unknown, unknown>).entries());
                for (const [i, [k, v]] of entries.entries()) {
                    output += `${JSON.stringify(k)}: ${component(v)}`;
                    if (i < entries.length - 1) output += ", ";
                }
                output += " }";
                return output;
            }
            case Array.prototype: {
                const array = (input as unknown[]).map(component);
                return `[ ${array.join(", ")} ]`;
            }
            case Set.prototype: {
                const set = [...(input as [])].map(component);
                return `[ ${set.join(", ")} ]`;
            }
        }
    }

    return `${input}`;
}

export { toSurqlString as toSurrealqlString };

import type { BigDecimal } from "../value/big-decimal.ts";
import type { DateTime } from "../value/datetime.ts";
import type { Decimal } from "../value/decimal.ts";
import type { Duration } from "../value/duration.ts";
import type { FileRef } from "../value/file.ts";
import { checkFloat, type Float } from "../value/float.ts";
import type { Future } from "../value/future.ts";
import type { Geometry } from "../value/geometry.ts";
import type { Interval } from "../value/interval.ts";
import type { PlainDate } from "../value/plain-date.ts";
import type { PlainTime } from "../value/plain-time.ts";
import type { Range } from "../value/range.ts";
import type { RecordId } from "../value/record-id.ts";
import type { RecordIdRange } from "../value/record-id-range.ts";
import type { Regex } from "../value/regex.ts";
import type { SizedNumber, U64 } from "../value/sized.ts";
import type { StringRecordId } from "../value/string-record-id.ts";
import type { Table } from "../value/table.ts";
import type { Timestamp } from "../value/timestamp.ts";
import type { Uuid } from "../value/uuid.ts";
import { Value } from "../value/value.ts";

/**
 * The type of what `jsonify` returns for a `T`. Each SurrealDB value becomes the JSON it writes,
 * and an object, array, tuple, `Map` or `Set` has each of its members converted. An interface
 * converts as the type alias of the same shape does. A type cannot tell an interface from the
 * instance type of a class, so the instance of a class that is not a SurrealDB value, which
 * `jsonify` returns as it is, is typed as the object it would be converted as.
 */
export type Jsonify<T> = T extends U64
    ? string
    : T extends SizedNumber | Float
      ? number
      : JsonifyValue<T>;

/** What `jsonify` returns as it is: a primitive, a function, binary data or a pattern. */
type Unconverted =
    | string
    | number
    | bigint
    | boolean
    | symbol
    | null
    | undefined
    | ((...args: never) => unknown)
    | (abstract new (
          ...args: never
      ) => unknown)
    | ArrayBuffer
    | ArrayBufferView
    | RegExp;

type JsonifyValue<T> = T extends
    | Date
    | DateTime
    | Uuid
    | Decimal
    | Duration
    | Future
    | FileRef
    | Range<unknown, unknown>
    | StringRecordId
    | PlainDate
    | PlainTime
    | Timestamp
    | Interval
    | BigDecimal
    | Regex
    ? string
    : T extends Unconverted
      ? T
      : T extends RecordId<infer Tb>
        ? `${Tb}:${string}`
        : T extends RecordIdRange<infer Tb>
          ? `${Tb}:${string}..${string}`
          : T extends Table<infer Tb>
            ? `${Tb}`
            : T extends Geometry
              ? ReturnType<T["toJSON"]>
              : T extends Map<infer K, infer V>
                ? Map<K, Jsonify<V>>
                : T extends Set<infer V>
                  ? Set<Jsonify<V>>
                  : T extends object
                    ? { [K in keyof T]: Jsonify<T[K]> }
                    : T;

/**
 * Recursively convert any supported SurrealQL value into a serializable JSON representation.
 *
 * @param input The input value
 * @returns JSON-safe representation
 */
export function jsonify<T>(input: T): Jsonify<T> {
    if (typeof input === "object") {
        if (input === null) return null as Jsonify<T>;
        checkFloat(input);

        if (input instanceof Date || input instanceof Value) {
            return input.toJSON() as Jsonify<T>;
        }

        switch (Object.getPrototypeOf(input)) {
            case Object.prototype: {
                const entries = Object.entries(input as object);
                const mapped = entries
                    .map(([k, v]) => [k, jsonify(v)])
                    .filter(([_, v]) => v !== undefined);
                return Object.fromEntries(mapped) as Jsonify<T>;
            }
            case Map.prototype: {
                const entries = Array.from(input as [string, unknown][]);
                const mapped = entries
                    .map(([k, v]) => [k, jsonify(v)])
                    .filter(([_, v]) => v !== undefined);
                return new Map(mapped as [string, unknown][]) as Jsonify<T>;
            }
            case Array.prototype:
                return (input as []).map(jsonify) as Jsonify<T>;
            case Set.prototype:
                return new Set([...(input as [])].map(jsonify)) as Jsonify<T>;
        }
    }

    return input as Jsonify<T>;
}

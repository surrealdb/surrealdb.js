import { checkFloat } from "../value/float.ts";
import type {
    BigDecimal,
    DateTime,
    Decimal,
    Duration,
    FileRef,
    Float,
    Future,
    Geometry,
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
    U64,
    Uuid,
} from "../value/index.ts";
import { Value } from "../value/value.ts";

export type Jsonify<T> = T extends U64
    ? string
    : T extends SizedNumber | Float
      ? number
      : JsonifyValue<T>;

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
    : T extends undefined
      ? undefined
      : T extends Record<string | number | symbol, unknown> | Array<unknown>
        ? { [K in keyof T]: Jsonify<T[K]> }
        : T extends Map<infer K, infer V>
          ? Map<K, Jsonify<V>>
          : T extends Set<infer V>
            ? Set<Jsonify<V>>
            : T extends Geometry
              ? ReturnType<T["toJSON"]>
              : T extends RecordId<infer Tb>
                ? `${Tb}:${string}`
                : T extends RecordIdRange<infer Tb>
                  ? `${Tb}:${string}..${string}`
                  : T extends Table<infer Tb>
                    ? `${Tb}`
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

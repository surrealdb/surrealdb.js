/**
 * Ported from 2.x `integration/integrity.test.ts`: values reach the server and come back as they
 * were sent, on every target. A value the wire cannot carry is refused before anything is sent,
 * with `SurrealEncodeError`, where 2.x threw `SurrealSqonError` (decision 26).
 */
import { expect } from "bun:test";
import { RecordId, Surreal, Table } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { run, suite } from "../harness.ts";

const testTable = new Table("test");

const fieldsOf = (value: unknown): Readonly<Record<string, unknown>> =>
    typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};

const firstOf = (value: unknown): unknown => (Array.isArray(value) ? value[0] : undefined);

const tagOf = (exit: Exit.Exit<unknown, { readonly _tag: string }>): string | undefined => {
    const error = Exit.findErrorOption(exit);
    return error._tag === "Some" ? error.value._tag : undefined;
};

run(
    suite({
        name: "data integrity",
        tests: [
            {
                name: "an invalid date is refused before it is sent",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const exit = yield* Effect.exit(
                        db.create(new RecordId("foo", 1), {
                            content: { date: new Date(Number.NaN) },
                        }),
                    );
                    expect(tagOf(exit)).toBe("SurrealEncodeError");
                    // Nothing was sent: the table the record would have made does not exist.
                    const [info] = yield* db.query("INFO FOR DB");
                    expect("foo" in fieldsOf(fieldsOf(info).tables)).toBe(false);
                }),
            },
            {
                name: "NaN number handling",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const record = fieldsOf(
                        yield* db.create(new RecordId("test", "nan"), {
                            content: {
                                value: Number.NaN,
                                nested: { nan: Number.NaN, regular: 42 },
                                array: [Number.NaN, 1, 2, Number.NaN],
                            },
                        }),
                    );
                    expect(record.value).toBeNaN();
                    expect(fieldsOf(record.nested).nan).toBeNaN();
                    expect(fieldsOf(record.nested).regular).toBe(42);
                    expect(record.array).toEqual([Number.NaN, 1, 2, Number.NaN]);
                }),
            },
            {
                name: "Infinity number handling",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const record = fieldsOf(
                        yield* db.create(new RecordId("test", "infinity"), {
                            content: {
                                positiveInfinity: Number.POSITIVE_INFINITY,
                                negativeInfinity: Number.NEGATIVE_INFINITY,
                                mixed: {
                                    pos: Number.POSITIVE_INFINITY,
                                    neg: Number.NEGATIVE_INFINITY,
                                    zero: 0,
                                },
                            },
                        }),
                    );
                    expect(record.positiveInfinity).toBe(Number.POSITIVE_INFINITY);
                    expect(record.negativeInfinity).toBe(Number.NEGATIVE_INFINITY);
                    expect(record.mixed).toEqual({
                        pos: Number.POSITIVE_INFINITY,
                        neg: Number.NEGATIVE_INFINITY,
                        zero: 0,
                    });
                }),
            },
            {
                name: "large numbers",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const safe = fieldsOf(
                        firstOf(
                            yield* db.create(testTable, {
                                content: { largeNumber: Number.MAX_SAFE_INTEGER },
                            }),
                        ),
                    );
                    expect(safe.largeNumber).toBe(Number.MAX_SAFE_INTEGER);
                    const big = fieldsOf(
                        firstOf(
                            yield* db.create(testTable, {
                                content: { largeNumber: 1844674407370955161n },
                            }),
                        ),
                    );
                    expect(big.largeNumber).toBe(1844674407370955161n);
                    // Past the signed 64-bit range: refused, by the client or by the server.
                    const tooLarge = yield* Effect.exit(
                        db.create(testTable, { content: { largeNumber: 999999999999999999999n } }),
                    );
                    expect(Exit.isFailure(tooLarge)).toBe(true);
                }),
            },
            {
                name: "very small numbers",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const id = new RecordId("test", "small");
                    yield* db.create(id, {
                        content: {
                            minSafeInteger: Number.MIN_SAFE_INTEGER,
                            epsilon: Number.EPSILON,
                            verySmall: 0.0000000000000001,
                            negativeSmall: -0.0000000000000001,
                        },
                    });
                    expect(yield* db.select(id)).toMatchObject({
                        minSafeInteger: Number.MIN_SAFE_INTEGER,
                        epsilon: Number.EPSILON,
                        verySmall: 0.0000000000000001,
                        negativeSmall: -0.0000000000000001,
                    });
                }),
            },
            {
                name: "zero and negative zero",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const id = new RecordId("test", "zero");
                    yield* db.create(id, {
                        content: { zero: 0, negativeZero: -0, array: [0, -0, 0.0] },
                    });
                    const result = fieldsOf(yield* db.select(id));
                    expect(result.zero).toBe(0);
                    const values = Array.isArray(result.array) ? result.array : [];
                    expect(values).toHaveLength(3);
                    for (const value of values) expect(value === 0).toBe(true);
                }),
            },
            {
                name: "null and undefined: null is kept, and an absent value is absent",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const id = new RecordId("test", "nullish");
                    yield* db.create(id, {
                        content: {
                            nullValue: null,
                            undefinedValue: undefined,
                            nested: {
                                null: null,
                                undefined: undefined,
                                mixed: [null, undefined, "value"],
                            },
                        },
                    });
                    const result = fieldsOf(yield* db.select(id));
                    expect(result.nullValue).toBe(null);
                    expect("undefinedValue" in result).toBe(false);
                    expect(fieldsOf(result.nested).null).toBe(null);
                }),
            },
            {
                name: "a bigint in the safe integer range is read as a number",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const id = new RecordId("test", "bigint-downcast");
                    yield* db.create(id, {
                        content: {
                            number: 123,
                            bigintDowncasted: 123n,
                            bigintNotDowncasted: 9007199254740993n,
                        },
                    });
                    expect(yield* db.select(id)).toMatchObject({
                        number: 123,
                        bigintDowncasted: 123,
                        bigintNotDowncasted: 9007199254740993n,
                    });
                }),
            },
        ],
    }),
);

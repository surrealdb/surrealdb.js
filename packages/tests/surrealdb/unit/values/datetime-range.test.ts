/**
 * A datetime past what JavaScript's `Date` holds, about 275760 years either side of 1970, can be
 * made from a number, a bigint, a tuple or a text with a seven-digit year. 2.2.2 wrote its text
 * with `Date`, so `toString`, `toISOString` and the JSON encoder threw a `RangeError`; the CBOR
 * and JSON encoders of 3.0 threw it too, while building the message of the strict wire check's
 * refusal. Its text is now written by the calendar's own rule, so the datetime can be read out,
 * and the encoders refuse it as out of range with a `WireValueError` at its path (decision 26).
 */
import { describe, expect, test } from "bun:test";
import { CborCodec, DateTime, JsonCodec, WireValueError } from "@surrealdb/sqon";
import fc from "fast-check";

/** The latest whole second `Date` holds, either side of 1970 */
const DATE_LIMIT = 8_640_000_000_000n;

/** Seconds of a seven-digit year, the most a datetime's text is read with */
const SEVEN_DIGITS = 315_000_000_000_000n;

const beyondDate = fc.oneof(
    fc.bigInt({ min: DATE_LIMIT + 1n, max: SEVEN_DIGITS }),
    fc.bigInt({ min: -SEVEN_DIGITS, max: -DATE_LIMIT - 1n }),
);

const refusal = (encode: () => unknown): unknown => {
    try {
        encode();
    } catch (error) {
        return error;
    }
    return undefined;
};

describe("a datetime past what Date holds", () => {
    test("its text is written as Date writes a year, and reads back as the same moment", () => {
        fc.assert(
            fc.property(beyondDate, fc.bigInt({ min: 0n, max: 999_999_999n }), (s, ns) => {
                const text = new DateTime([s, ns]).toISOString();
                expect(text).toMatch(/^[+-]\d{6,7}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
                expect(new DateTime(text).toCompact()).toStrictEqual([s, ns]);
            }),
        );
    });

    test("on either side of the limit, the text follows on from Date's", () => {
        const last = new DateTime(DATE_LIMIT).toISOString();
        expect(last).toBe(new Date(Number(DATE_LIMIT) * 1000).toISOString());
        expect(new DateTime(DATE_LIMIT + 1n).toISOString()).toBe("+275760-09-13T00:00:01.000Z");
        expect(new DateTime(-DATE_LIMIT - 1n).toISOString()).toBe("-271821-04-19T23:59:59.000Z");
    });

    test("toString and toISOString write it, and do not throw", () => {
        const far = new DateTime("+1234567-01-01T00:00:00Z");
        expect(far.toString()).toBe("+1234567-01-01T00:00:00.000Z");
        const text = "-1234567-03-01T12:34:56.000000005Z";
        expect(new DateTime(text).toISOString()).toBe(text);
    });

    test("the CBOR and JSON encoders refuse it as out of range, at its path", () => {
        const far = new DateTime("+1234567-01-01T00:00:00Z");
        for (const encode of [
            () => CborCodec.DEFAULT.encode({ at: [far] }),
            () => JsonCodec.DEFAULT.encode({ at: [far] }),
        ]) {
            const error = refusal(encode);
            expect(error).toBeInstanceOf(WireValueError);
            expect(error).toMatchObject({ reason: "out-of-range", path: ["at", 0] });
            expect(String(Reflect.get(Object(error), "message"))).toContain("+1234567-01-01");
        }
    });
});

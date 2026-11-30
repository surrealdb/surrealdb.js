/**
 * Decision 26: `new DateTime(new Date(-1500))` rendered `1969-12-31T23:59:57.-5Z`, a second early
 * with a negative fraction, and encoded the same pair.
 *
 * That the stored fraction is never negative is a type: the field is a `SubSecond`, which only
 * `split` makes (`typecheck/values/epoch.ts`). What a type cannot see is that the arithmetic is
 * right, so these are property tests against JavaScript's own `Date`, which is correct before 1970.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec, DateTime, JsonCodec, WireValueError } from "@surrealdb/sqon";
import fc from "fast-check";

const SECOND = 1_000_000_000n;

/** Every millisecond `Date` can hold, which reaches 271,821 BC */
const milliseconds = fc.integer({ min: -8_640_000_000_000_000, max: 8_640_000_000_000_000 });

/** Nanoseconds since the epoch, around it and across the range `Date` can format */
const nanoseconds = fc.oneof(
    fc.bigInt({ min: -10n * SECOND, max: 10n * SECOND }),
    fc.bigInt({
        min: -8_640_000_000_000_000n * 1_000_000n,
        max: 8_640_000_000_000_000n * 1_000_000n,
    }),
);

/** The moment a codec read back, or undefined when it read something that is not a datetime */
const nanosecondsOf = (read: unknown) => (read instanceof DateTime ? read.nanoseconds : undefined);

/** An ISO string up to its whole seconds */
const wholeSecondsOf = (iso: string) => iso.replace(/\.\d+Z$/, "");

/** The fraction of an ISO string, without trailing zeros, as the SDK writes it */
const fractionOf = (iso: string) => /\.(\d+)Z$/.exec(iso)?.[1] ?? "";

describe("decision 26: a datetime before 1970 keeps its second and its fraction", () => {
    test("the defect of 2.x", () => {
        const before = new DateTime(new Date(-1500));
        expect(before.toISOString()).toBe("1969-12-31T23:59:58.5Z");
        expect(before.toCompact()).toEqual([-2n, 500_000_000n]);
        expect(new DateTime([-1n, -500_000_000n]).toISOString()).toBe("1969-12-31T23:59:58.5Z");
        expect(DateTime.fromEpochNanoseconds(-1n).toISOString()).toBe(
            "1969-12-31T23:59:59.999999999Z",
        );
    });

    test("a Date gives the same moment and the same text as JavaScript's own", () => {
        fc.assert(
            fc.property(milliseconds, (ms) => {
                const date = new Date(ms);
                const value = new DateTime(date);
                const [seconds, fraction] = value.toCompact();

                expect(fraction >= 0n && fraction < SECOND).toBe(true);
                expect(value.nanoseconds).toBe(BigInt(ms) * 1_000_000n);
                expect(value.toDate().getTime()).toBe(ms);
                expect(seconds).toBe(BigInt(Math.floor(ms / 1000)));
                expect(Date.parse(value.toISOString())).toBe(ms);
                expect(wholeSecondsOf(value.toISOString())).toBe(
                    wholeSecondsOf(date.toISOString()),
                );
            }),
            { numRuns: 20_000 },
        );
    });

    test("any count of nanoseconds is the second below it and a fraction forwards", () => {
        fc.assert(
            fc.property(nanoseconds, (total) => {
                const value = DateTime.fromEpochNanoseconds(total);
                const [seconds, fraction] = value.toCompact();

                expect(value.nanoseconds).toBe(total);
                expect(fraction >= 0n && fraction < SECOND).toBe(true);
                expect(seconds * SECOND + fraction).toBe(total);

                const iso = value.toISOString();
                const digits = fraction.toString().padStart(9, "0").replace(/0+$/, "");
                expect(fractionOf(iso)).toBe(fraction === 0n ? "000" : digits);
                expect(new DateTime(iso).nanoseconds).toBe(total);
            }),
            { numRuns: 20_000 },
        );
    });

    test("a pair of any signs is carried to the same moment", () => {
        fc.assert(
            fc.property(
                fc.bigInt({ min: -(10n ** 12n), max: 10n ** 12n }),
                fc.bigInt({ min: -(10n ** 12n), max: 10n ** 12n }),
                (seconds, fraction) => {
                    const value = new DateTime([seconds, fraction]);
                    expect(value.nanoseconds).toBe(seconds * SECOND + fraction);
                    expect(value.toCompact()[1] >= 0n).toBe(true);
                },
            ),
            { numRuns: 20_000 },
        );
    });

    test("the codecs carry the moment, not a negative fraction", () => {
        const cbor = new CborCodec({});
        const json = new JsonCodec({});
        fc.assert(
            fc.property(nanoseconds, (total) => {
                const value = DateTime.fromEpochNanoseconds(total);

                // Both carry what the server holds, and refuse the rest before it is sent
                const [seconds] = value.toCompact();
                if (seconds >= -8_334_601_228_800n && seconds <= 8_210_266_876_799n) {
                    expect(nanosecondsOf(cbor.decode(cbor.encode(value)))).toBe(total);
                    expect(nanosecondsOf(json.decode(json.encode(value)))).toBe(total);
                } else {
                    expect(() => cbor.encode(value)).toThrow(WireValueError);
                    expect(() => json.encode(value)).toThrow(WireValueError);
                }
            }),
            { numRuns: 5_000 },
        );
    });

    test("adding and taking away a duration crosses 1970 both ways", () => {
        const before = DateTime.fromEpochNanoseconds(-1n);
        const after = DateTime.fromEpochNanoseconds(1n);
        expect(before.diff(after).nanoseconds).toBe(2n);
        expect(after.sub(before.diff(after)).nanoseconds).toBe(-1n);
        expect(before.add(before.diff(after)).nanoseconds).toBe(1n);
    });
});

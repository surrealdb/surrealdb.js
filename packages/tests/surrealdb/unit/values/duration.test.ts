/**
 * Decision 26: `Duration.nanoseconds(-5000000000n)` was made, rendered as `0ns` and encoded as
 * zero. A negative duration is now refused, and so is one longer than the server holds.
 *
 * That the stored parts are in range is a type: the fields are `UnsignedSeconds` and `SubSecond`,
 * which only `splitDuration` makes (`typecheck/values/epoch.ts`). What a type cannot see is the
 * number a caller computes at run time, so these are property tests of the arithmetic.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec, Duration, InvalidDurationError, JsonCodec } from "@surrealdb/sqon";
import fc from "fast-check";

const SECOND = 1_000_000_000n;
const LONGEST = (2n ** 64n - 1n) * SECOND + (SECOND - 1n);

/** The duration, or the error it was refused with */
const attempt = (make: () => Duration): Duration | InvalidDurationError => {
    try {
        return make();
    } catch (error) {
        if (error instanceof InvalidDurationError) return error;
        throw error;
    }
};

/** The nanoseconds of what a codec read back, or undefined when it is not a duration */
const nanosecondsOf = (read: unknown) => (read instanceof Duration ? read.nanoseconds : undefined);

const held = fc.oneof(
    fc.bigInt({ min: 0n, max: 10n * SECOND }),
    fc.bigInt({ min: 0n, max: LONGEST }),
    fc.constant(LONGEST),
);

describe("decision 26: a duration is never negative", () => {
    test("the defect of 2.x", () => {
        expect(attempt(() => Duration.nanoseconds(-5_000_000_000n))).toBeInstanceOf(
            InvalidDurationError,
        );
        expect(attempt(() => Duration.seconds(1).sub(Duration.seconds(2)))).toBeInstanceOf(
            InvalidDurationError,
        );
        expect(attempt(() => new Duration([LONGEST / SECOND + 1n]))).toBeInstanceOf(
            InvalidDurationError,
        );
        expect(Duration.nanoseconds(0).toString()).toBe("0ns");
    });

    test("every negative count of nanoseconds is refused, by every way of making one", () => {
        fc.assert(
            fc.property(fc.bigInt({ min: -(10n ** 30n), max: -1n }), (total) => {
                for (const make of [
                    () => Duration.nanoseconds(total),
                    () => new Duration([0n, total]),
                    () => new Duration([total / SECOND - 1n, SECOND - 1n]),
                    () => Duration.nanoseconds(-total).mul(-1),
                    () => Duration.nanoseconds(-total).div(-1),
                    () => Duration.nanoseconds(0).sub(Duration.nanoseconds(-total)),
                ]) {
                    expect(attempt(make)).toBeInstanceOf(InvalidDurationError);
                }
            }),
            { numRuns: 5_000 },
        );
    });

    test("a duration longer than the server holds is refused", () => {
        fc.assert(
            fc.property(fc.bigInt({ min: LONGEST + 1n, max: LONGEST * 4n }), (total) => {
                expect(attempt(() => Duration.nanoseconds(total))).toBeInstanceOf(
                    InvalidDurationError,
                );
            }),
        );
    });

    test("a duration in range keeps its length, its text and its encoding", () => {
        const cbor = new CborCodec({});
        const json = new JsonCodec({});
        fc.assert(
            fc.property(held, (total) => {
                const value = Duration.nanoseconds(total);
                const [seconds = 0n, fraction = 0n] = value.toCompact();

                expect(value.nanoseconds).toBe(total);
                expect(seconds * SECOND + fraction).toBe(total);
                expect(fraction >= 0n && fraction < SECOND).toBe(true);
                expect(new Duration(value.toString()).nanoseconds).toBe(total);
                expect(nanosecondsOf(cbor.decode(cbor.encode(value)))).toBe(total);
                expect(nanosecondsOf(json.decode(json.encode(value)))).toBe(total);
            }),
            { numRuns: 5_000 },
        );
    });

    test("a difference of a pair of any signs that is not negative is kept", () => {
        fc.assert(
            fc.property(
                fc.bigInt({ min: -(10n ** 12n), max: 10n ** 12n }),
                fc.bigInt({ min: -(10n ** 21n), max: 10n ** 21n }),
                (seconds, fraction) => {
                    const total = seconds * SECOND + fraction;
                    const made = attempt(() => new Duration([seconds, fraction]));
                    if (total < 0n) expect(made).toBeInstanceOf(InvalidDurationError);
                    else expect(nanosecondsOf(made)).toBe(total);
                },
            ),
            { numRuns: 20_000 },
        );
    });
});

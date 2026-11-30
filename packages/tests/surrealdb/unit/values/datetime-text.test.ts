/**
 * Defect D20 of `v3/DECISIONS.md`'s register: 2.2.2 read a datetime's text with `Date`, which
 * rolls an impossible date such as `2023-02-29` into March, and fell back to `Date.parse` for any
 * other form, which keeps milliseconds only, so a six-digit signed year or an offset lost its
 * nanoseconds, and a time with no zone was read in the machine's own zone.
 *
 * The text is now read by the server's rule (`parseDateTime` in `sqon/src/internal/calendar.ts`).
 * A type cannot see which strings name a moment, so the proof is the server's own answers,
 * recorded below, and property tests against `Date.UTC`, which is correct for every year it holds.
 */
import { describe, expect, test } from "bun:test";
import { DateTime, InvalidDateError, JsonCodec, TextCodec } from "@surrealdb/sqon";
import fc from "fast-check";

const SECOND = 1_000_000_000n;

/** What SurrealDB 3.3.4 answered to `RETURN d"<text>"`: the moment it read, or a parse error */
type ServerVector =
    | { readonly text: string; readonly reads: string }
    | { readonly text: string; readonly refused: string };

const serverVectors = [
    { text: "2023-02-29T00:00:00Z", refused: "date outside of valid range" },
    { text: "2023-02-29", refused: "date outside of valid range" },
    { text: "1900-02-29", refused: "date outside of valid range" },
    { text: "2023-13-01", refused: "section not within allowed range" },
    { text: "2023-00-10", refused: "section not within allowed range" },
    { text: "2023-01-00", refused: "section not within allowed range" },
    { text: "2023-01-01T24:00:00Z", refused: "time outside of valid range" },
    { text: "2023-01-01T23:60:00Z", refused: "section not within allowed range" },
    { text: "2016-12-31T23:59:60Z", refused: "time outside of valid range" },
    { text: "2023-01-01T00:00:00", refused: "expected datetime timezone" },
    { text: "2023-01-01T00:00Z", refused: "expected datetime separator characters `:`" },
    { text: "2023-01-01T00:00:00+0200", refused: "expected datetime separator characters `:`" },
    { text: "2023-01-01T00:00:00+02", refused: "expected datetime separator character `:`" },
    { text: "2023-01-01T00:00:00+24:00", refused: "section not within allowed range" },
    { text: "2023-01-01T00:00:00-00:60", refused: "section not within allowed range" },
    { text: "2023-01-01T00:00:00.Z", refused: "expected at least a single digit" },
    { text: "123-01-01", refused: "expected digit character" },
    { text: "00000001-01-01", refused: "expected datetime separator characters `-`" },
    { text: "2023-1-01", refused: "expected digit character" },
    { text: "2023-01-01T0:00:00Z", refused: "expected digit character" },
    { text: " 2023-01-01", refused: "expected digit character" },
    { text: "2024-02-29", reads: "2024-02-29T00:00:00Z" },
    { text: "2000-02-29", reads: "2000-02-29T00:00:00Z" },
    { text: "2023-02-28", reads: "2023-02-28T00:00:00Z" },
    { text: "0123-01-01", reads: "0123-01-01T00:00:00Z" },
    { text: "0000-01-01", reads: "0000-01-01T00:00:00Z" },
    { text: "-000000-01-01", reads: "0000-01-01T00:00:00Z" },
    { text: "+000000-01-01", reads: "0000-01-01T00:00:00Z" },
    { text: "+2023-01-01", reads: "2023-01-01T00:00:00Z" },
    { text: "00001-01-01", reads: "0001-01-01T00:00:00Z" },
    { text: "0000001-01-01", reads: "0001-01-01T00:00:00Z" },
    { text: "-0000001-01-01", reads: "-0001-01-01T00:00:00Z" },
    { text: "-000001-01-01T00:00:00Z", reads: "-0001-01-01T00:00:00Z" },
    { text: "20230-01-01T00:00:00Z", reads: "+20230-01-01T00:00:00Z" },
    { text: "-262143-01-01", reads: "-262143-01-01T00:00:00Z" },
    { text: "+262142-12-31T23:59:59.999999999Z", reads: "+262142-12-31T23:59:59.999999999Z" },
    { text: "+002023-01-01T00:00:00.123456789Z", reads: "2023-01-01T00:00:00.123456789Z" },
    {
        text: "2023-01-01T00:00:00.123456789+02:00",
        reads: "2022-12-31T22:00:00.123456789Z",
    },
    { text: "2023-01-01T00:00:00+23:59", reads: "2022-12-31T00:01:00Z" },
    { text: "2023-01-01T23:59:59-01:00", reads: "2023-01-02T00:59:59Z" },
    { text: "2023-01-01T00:00:00-00:00", reads: "2023-01-01T00:00:00Z" },
    { text: "2023-01-01T00:00:00.5+00:00", reads: "2023-01-01T00:00:00.500Z" },
    { text: "2023-01-01 00:00:00Z", reads: "2023-01-01T00:00:00Z" },
    { text: "2023-01-01t00:00:00z", reads: "2023-01-01T00:00:00Z" },
] as const satisfies readonly ServerVector[];

/** The moment of a text the server wrote: a `Z` form, which `Date.UTC` reads to the second */
function momentOf(display: string): bigint {
    const match = /^([+-]?\d{4,6})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z$/.exec(
        display,
    );
    if (!match) throw new Error(`not a server display: ${display}`);
    const [, y, mo, d, h, mi, s, f] = match;
    return utcNanos(Number(y), Number(mo), Number(d), Number(h), Number(mi), Number(s), f ?? "");
}

/** Nanoseconds since 1970 by `Date.UTC`, which takes a year below 100 literally once it is set */
function utcNanos(
    year: number,
    month: number,
    day: number,
    hours: number,
    minutes: number,
    seconds: number,
    fraction: string,
): bigint {
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(hours, minutes, seconds, 0);
    return BigInt(date.getTime()) * 1_000_000n + BigInt(fraction.padEnd(9, "0") || "0");
}

const pad = (value: number, width = 2) => String(value).padStart(width, "0");

describe("D20: a datetime's text is read by the server's rule", () => {
    test("the defect of 2.x: an impossible date is refused, not rolled into the next month", () => {
        for (const text of [
            "2023-02-29T00:00:00Z",
            "2023-02-29",
            "2023-02-29T00:00:00+02:00",
            "2023-04-31T12:00:00.123456789Z",
            "+002023-02-29T00:00:00Z",
        ]) {
            expect(() => new DateTime(text), text).toThrow(InvalidDateError);
        }
    });

    test("the defect of 2.x: a six-digit signed year and an offset keep their nanoseconds", () => {
        expect(new DateTime("+002023-01-01T00:00:00.123456789Z").toCompact()).toEqual([
            1_672_531_200n,
            123_456_789n,
        ]);
        expect(new DateTime("-000001-06-15T12:00:00.000000001Z").toCompact()[1]).toBe(1n);
        expect(new DateTime("+020230-01-01T00:00:00.987654321Z").toCompact()[1]).toBe(987_654_321n);
        expect(new DateTime("2023-01-01T00:00:00.123456789+02:00").toCompact()).toEqual([
            1_672_524_000n,
            123_456_789n,
        ]);
    });

    test("the defect of 2.x: a time with no zone is refused, not read in the machine's zone", () => {
        expect(() => new DateTime("2023-01-01T00:00:00")).toThrow(InvalidDateError);
        expect(() => new DateTime("2023-01-01 00:00:00")).toThrow(InvalidDateError);
        expect(() => new DateTime("Jan 1 2023")).toThrow(InvalidDateError);
    });

    test("every answer SurrealDB 3.3.4 gave is the SDK's answer too", () => {
        for (const vector of serverVectors) {
            if ("refused" in vector) {
                expect(() => new DateTime(vector.text), vector.text).toThrow(InvalidDateError);
            } else {
                expect(new DateTime(vector.text).nanoseconds, vector.text).toBe(
                    momentOf(vector.reads),
                );
            }
        }
    });

    test("any date, time, fraction and zone in the grammar reads as the moment Date.UTC gives", () => {
        const fields = fc.record({
            year: fc.integer({ min: -271_820, max: 275_759 }),
            month: fc.integer({ min: 1, max: 12 }),
            day: fc.integer({ min: 1, max: 28 }),
            hours: fc.integer({ min: 0, max: 23 }),
            minutes: fc.integer({ min: 0, max: 59 }),
            seconds: fc.integer({ min: 0, max: 59 }),
            fraction: fc.stringMatching(/^\d{0,9}$/),
            separator: fc.constantFrom("T", "t", " "),
            zone: fc.oneof(
                fc.constantFrom("Z", "z"),
                fc.record({
                    sign: fc.constantFrom(1, -1),
                    hours: fc.integer({ min: 0, max: 23 }),
                    minutes: fc.integer({ min: 0, max: 59 }),
                }),
            ),
        });
        fc.assert(
            fc.property(fields, (f) => {
                const year =
                    f.year >= 0 && f.year <= 9999
                        ? pad(f.year, 4)
                        : `${f.year < 0 ? "-" : "+"}${pad(Math.abs(f.year), 6)}`;
                const fraction = f.fraction === "" ? "" : `.${f.fraction}`;
                const zone =
                    typeof f.zone === "string"
                        ? f.zone
                        : `${f.zone.sign < 0 ? "-" : "+"}${pad(f.zone.hours)}:${pad(f.zone.minutes)}`;
                const offset =
                    typeof f.zone === "string"
                        ? 0n
                        : BigInt(f.zone.sign * (f.zone.hours * 60 + f.zone.minutes) * 60) * SECOND;
                const text = `${year}-${pad(f.month)}-${pad(f.day)}${f.separator}${pad(f.hours)}:${pad(f.minutes)}:${pad(f.seconds)}${fraction}${zone}`;

                const expected =
                    utcNanos(f.year, f.month, f.day, f.hours, f.minutes, f.seconds, f.fraction) -
                    offset;
                const value = new DateTime(text);
                expect(value.nanoseconds).toBe(expected);
                expect(value.toCompact()[1] >= 0n && value.toCompact()[1] < SECOND).toBe(true);
            }),
            { numRuns: 20_000 },
        );
    });

    test("a day past its month's end is refused in every month of every year", () => {
        fc.assert(
            fc.property(
                fc.integer({ min: -271_820, max: 275_759 }),
                fc.integer({ min: 1, max: 12 }),
                fc.integer({ min: 0, max: 3 }),
                (year, month, past) => {
                    const probe = new Date(0);
                    probe.setUTCFullYear(year, month, 0);
                    const last = probe.getUTCDate();
                    const day = last + 1 + past;
                    const yyyy =
                        year >= 0 && year <= 9999
                            ? pad(year, 4)
                            : `${year < 0 ? "-" : "+"}${pad(Math.abs(year), 6)}`;
                    const lastText = `${yyyy}-${pad(month)}-${pad(last)}`;
                    expect(new DateTime(lastText).nanoseconds).toBe(
                        utcNanos(year, month, last, 0, 0, 0, ""),
                    );
                    if (day <= 99) {
                        const text = `${yyyy}-${pad(month)}-${pad(day)}T00:00:00Z`;
                        expect(() => new DateTime(text), text).toThrow(InvalidDateError);
                    }
                },
            ),
            { numRuns: 20_000 },
        );
    });

    test("the codecs that read text read it by the same rule, native dates too", () => {
        const text = new TextCodec({ useNativeDates: true });
        expect(() => text.decode('d"2023-02-29T00:00:00Z"')).toThrow(InvalidDateError);
        const leap: unknown = text.decode('d"2024-02-29T00:00:00Z"');
        expect(leap).toEqual(new Date("2024-02-29T00:00:00Z"));

        const json = new JsonCodec({ useNativeDates: true });
        const sent = json.encode(new DateTime("2024-02-29T00:00:00.5Z"));
        const read: unknown = json.decode(sent);
        expect(read).toEqual(new Date("2024-02-29T00:00:00.500Z"));
    });
});

/**
 * Defects D18 and D19 of `v3/DEFECTS.md`: 2.2.2 wrote a datetime's text from `Date` at the
 * millisecond it rounded to, so `[-1 s, 999999999 ns]` came out a second late, as
 * `1970-01-01T00:00:00.999999999Z`, and the last nanosecond of the year 9999 was carried into
 * the year 10000. Which second a text names is a fact about a string, which no type can hold, so
 * the proof is the two moments and a property: every moment `Date` can hold is written as text
 * that reads back as the same moment.
 */
describe("D18, D19: a datetime's text names its own moment", () => {
    /** The seconds `Date` holds either side of 1970: the text is written through it */
    const LIMIT = 8_640_000_000_000n;

    test("the defect of 2.x: the last nanosecond before 1970 is not written a second late", () => {
        const value = new DateTime([-1n, 999_999_999n]);
        expect(value.toISOString()).toBe("1969-12-31T23:59:59.999999999Z");
        expect(new DateTime(value.toISOString()).toCompact()).toEqual([-1n, 999_999_999n]);
    });

    test("the defect of 2.x: the last nanosecond of the year 9999 stays in 9999", () => {
        const value = new DateTime("9999-12-31T23:59:59.999999999Z");
        expect(value.toISOString()).toBe("9999-12-31T23:59:59.999999999Z");
        expect(new DateTime(value.toISOString()).equals(value)).toBe(true);
    });

    test("every moment Date can hold is written as text that reads back as that moment", () => {
        const moments = fc.oneof(
            fc.tuple(
                fc.bigInt({ min: -LIMIT, max: LIMIT - 1n }),
                fc.bigInt({ min: 0n, max: SECOND - 1n }),
            ),
            // The edges, where 2.x rounded into the next second, year or era
            fc.tuple(
                fc.bigInt({ min: -LIMIT, max: LIMIT - 1n }),
                fc.constantFrom(0n, 1n, 999_999_999n, 999_000_000n, 500_000_000n),
            ),
        );
        fc.assert(
            fc.property(moments, ([seconds, nanoseconds]) => {
                const value = new DateTime([seconds, nanoseconds]);
                const text = value.toISOString();
                expect(new DateTime(text).toCompact(), text).toEqual([seconds, nanoseconds]);
                expect(JSON.parse(JSON.stringify(value))).toBe(text);
            }),
            { numRuns: 20_000 },
        );
    });
});

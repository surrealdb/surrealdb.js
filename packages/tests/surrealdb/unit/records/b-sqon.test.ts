/**
 * What the ported value tests of `@surrealdb/sqon` left unasserted: the order `DateTime#compare`
 * gives in both directions, `DateTime#diff` taken either way round, and the parts of an
 * `Interval` through the JSON codec, each of which a broken implementation passed before.
 */
import { describe, expect, test } from "bun:test";
import { DateTime, Interval, JsonCodec } from "@surrealdb/sqon";

describe("sqon values, both directions", () => {
    const earlier = new DateTime("2024-01-01T00:00:00Z");
    const later = new DateTime("2024-01-01T02:00:00Z");

    test("compare orders an earlier moment before a later one, and the same as equal", () => {
        expect(earlier.compare(later)).toBe(-1);
        expect(later.compare(earlier)).toBe(1);
        expect(earlier.compare(new DateTime("2024-01-01T00:00:00Z"))).toBe(0);
    });

    test("diff is the same duration whichever moment it is taken from", () => {
        expect(earlier.diff(later).nanoseconds).toBe(7_200_000_000_000n);
        expect(later.diff(earlier).nanoseconds).toBe(7_200_000_000_000n);
    });

    test("an interval keeps its months, days and micros apart through the JSON codec", () => {
        const codec = new JsonCodec({});
        const read = codec.decode(codec.encode(new Interval([1, 2, 3n])));
        expect(read).toBeInstanceOf(Interval);
        if (!(read instanceof Interval)) return;
        expect([read.months, read.days, read.micros]).toEqual([1, 2, 3n]);
    });
});

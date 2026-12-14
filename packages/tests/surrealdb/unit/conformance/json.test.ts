/** The protocol's typed values independent of the file-backed conformance runner. */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import fc from "fast-check";
import { fromJson, type Json, toJson } from "../../conformance/json.ts";

const roundTrip = (json: Json) => Effect.runSync(Effect.flatMap(fromJson(json), toJson));

// Canonical typed JSON: the form `toJson` writes, so reading and writing it gives it back.
const key = fc.string({ minLength: 1, maxLength: 6 }).filter((text) => !text.startsWith("$"));
const datetime = fc
    .tuple(
        fc.integer({ min: -2_000_000_000, max: 4_000_000_000 }),
        fc.integer({ min: 0, max: 999_999_999 }),
    )
    .map(([seconds, nanos]): Json => {
        const base = new Date(seconds * 1000).toISOString().slice(0, -5);
        return { $datetime: `${base}${nanos === 0 ? "" : `.${String(nanos).padStart(9, "0")}`}Z` };
    });
const leaf: fc.Arbitrary<Json> = fc.oneof(
    fc.constant(null),
    fc.boolean(),
    fc.string({ maxLength: 8 }),
    fc.integer({ min: -(2 ** 53), max: 2 ** 53 }),
    fc
        .bigInt({ min: 2n ** 53n + 1n, max: 2n ** 63n - 1n })
        .map((n): Json => ({ $int: n.toString() })),
    fc
        .double({ noNaN: true, noDefaultInfinity: true })
        .filter((n) => !Object.is(n, -0))
        .map((n): Json => ({ $float: n })),
    fc.constantFrom<Json>(
        { $float: 2 },
        { $float: 0 },
        { $float: "NaN" },
        { $float: "Infinity" },
        { $float: "-Infinity" },
        { $float: "-0" },
        { $none: null },
    ),
    fc.uuid().map((uuid): Json => ({ $uuid: uuid })),
    fc.integer({ min: 0, max: 1_000_000 }).map((n): Json => ({ $decimal: `${n}.5` })),
    datetime,
    fc
        .tuple(fc.integer({ min: 0, max: 2 ** 40 }), fc.integer({ min: 0, max: 999_999_999 }))
        .map(([s, ns]): Json => ({ $duration: [s, ns] })),
    key.map((name): Json => ({ $table: name })),
    fc
        .tuple(
            key,
            fc.oneof(fc.integer({ min: 0, max: 1000 }), fc.string({ minLength: 1, maxLength: 6 })),
        )
        .map(([table, id]): Json => ({ $record: { table, key: id } })),
    fc.uint8Array({ maxLength: 8 }).map(
        (bytes): Json => ({
            $bytes: [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(""),
        }),
    ),
    fc
        .tuple(fc.integer({ min: 0, max: 127 }), fc.integer({ min: 0, max: 255 }))
        .map(([i, u]): Json => [{ $i8: i }, { $u8: u }]),
);
const value: fc.Arbitrary<Json> = fc.letrec<{ value: Json }>((tie) => ({
    value: fc.oneof(
        { maxDepth: 3 },
        leaf,
        fc.array(tie("value"), { maxLength: 4 }),
        fc.dictionary(key, tie("value"), { maxKeys: 4 }),
    ),
})).value;

describe("conformance driver: typed JSON", () => {
    test("bytes retain their length and only the visible part of a view", () => {
        const bytes = Uint8Array.of(0x77, 0, 0xff, 0x10, 0x88);
        expect(Effect.runSync(toJson(bytes.subarray(1, 4)))).toEqual({ $bytes: "00ff10" });
        expect(Effect.runSync(toJson(bytes.buffer))).toEqual({ $bytes: "7700ff1088" });
        expect(Effect.runSync(toJson(new ArrayBuffer(0)))).toEqual({ $bytes: "" });
    });

    test("property: every canonical value reads into the SDK and writes back as it was", () => {
        fc.assert(
            fc.property(value, (json) => {
                expect(roundTrip(json)).toEqual(json);
            }),
            { numRuns: 500 },
        );
    });

    test("an object that would read as a typed value is written with $object, and reads back", () => {
        expect(roundTrip({ $object: { $uuid: "x" } })).toEqual({ $object: { $uuid: "x" } });
    });

    test("ranges, sets, files and geometry keep their form", () => {
        const samples: ReadonlyArray<Json> = [
            { $range: { start: { included: 1 }, end: { excluded: 5 } } },
            { $range: { start: null, end: { included: 2 } } },
            { $record: { table: "t", key: { $range: { start: { included: 1 }, end: null } } } },
            { $set: [1, 2] },
            { $file: { bucket: "b", key: "/k" } },
            { $geometry: { type: "Point", coordinates: [1.5, 2.5] } },
            {
                $geometry: {
                    type: "LineString",
                    coordinates: [
                        [1, 2],
                        [3, 4],
                    ],
                },
            },
        ];
        for (const sample of samples) expect(roundTrip(sample)).toEqual(sample);
    });

    test("a regex has no CBOR form, and is reported as such, not thrown", () => {
        const exit = Effect.runSyncExit(fromJson({ $regex: "a.*" }));
        expect(exit._tag).toBe("Failure");
    });
});

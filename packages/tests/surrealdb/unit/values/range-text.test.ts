/**
 * Defect D35: a value range wrote a text bound as a bare name, which the server reads as a field.
 *
 * `new Range(undefined, new BoundExcluded("z")).toString()` gave `..z`, and SurrealDB reads `..z`
 * as `..NONE`: `z` is the field `z` of nothing. A range from a record id to the text `z` was
 * `r"bla:a"..z`, which the server reads as `bla:a..NONE`. A record id range's bounds are keys,
 * where `z` is the key `z`, and the two shared one writer. A value range now writes each bound
 * as the value it holds. A type cannot see what text a range will be written as, so this is a
 * property test of the writer and the answers of the server, recorded below.
 */
import { describe, expect, test } from "bun:test";
import {
    BoundExcluded,
    BoundIncluded,
    jsonify,
    Range,
    RecordId,
    RecordIdRange,
    toSurqlString,
} from "@surrealdb/sqon";
import fc from "fast-check";

/**
 * What SurrealDB 3.3.4 answers to `RETURN <text>` over HTTP with JSON, for the text each range is
 * now written as. The second column is how the server writes the value back, so each line says
 * the server read the range that was meant.
 */
const answered: ReadonlyArray<readonly [Range<unknown, unknown>, string, string]> = [
    [new Range(undefined, new BoundExcluded("z")), '..s"z"', "..'z'"],
    [
        new Range(new BoundIncluded(new RecordId("bla", "a")), new BoundExcluded("z")),
        'r"bla:a"..s"z"',
        "bla:a..'z'",
    ],
    [new Range(new BoundIncluded("a"), new BoundIncluded("z")), 's"a"..=s"z"', "'a'..='z'"],
    [new Range(new BoundIncluded(1), new BoundExcluded(10)), "1..10", "1..10"],
    [new Range(new BoundExcluded(1.5), undefined), "1.5>..", "1.5f>.."],
    [
        new Range(
            new BoundIncluded(new Range(new BoundIncluded(1), new BoundExcluded(2))),
            undefined,
        ),
        "(1..2)..",
        "1..2..",
    ],
    [
        new Range(new BoundIncluded("1"), new BoundIncluded("it's")),
        's"1"..=s"it\'s"',
        `'1'..="it's"`,
    ],
    [
        new Range(new BoundIncluded([1, "a"]), new BoundIncluded({ a: "b" })),
        '[ 1, s"a" ]..={ "a": s"b" }',
        "[1, 'a']..={ a: 'b' }",
    ],
];

describe("D35: a value range writes each bound as the value it holds", () => {
    for (const [range, text, read] of answered) {
        test(`${text}, which the server reads as ${read}`, () => {
            expect(range.toString()).toBe(text);
            expect(toSurqlString(range)).toBe(text);
        });
    }

    test("any text bound is written as a string, never as a name", () => {
        fc.assert(
            fc.property(fc.string(), fc.string(), (begin, end) => {
                const range = new Range(new BoundIncluded(begin), new BoundExcluded(end));
                expect(range.toString()).toBe(`s${JSON.stringify(begin)}..s${JSON.stringify(end)}`);
            }),
        );
    });

    test("a record id range still writes its bounds as keys", () => {
        expect(
            new RecordIdRange("bla", new BoundIncluded("a"), new BoundExcluded("z")).toString(),
        ).toBe("bla:a..z");
    });

    test("jsonify, which writes a range as its text, gives the same text", () => {
        expect(jsonify(new Range(undefined, new BoundExcluded("z")))).toBe('..s"z"');
    });
});

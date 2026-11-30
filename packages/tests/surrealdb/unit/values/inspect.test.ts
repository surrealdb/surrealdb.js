/**
 * 2.2.2 gave every value class a readable, coloured `util.inspect` form, but only through the
 * `node` export condition, whose server build loaded `node:util`. 3.0 has no such condition: each
 * value class of `@surrealdb/sqon` carries the method under `Symbol.for("nodejs.util.inspect.custom")`
 * itself, and sqon imports nothing from `node:`. These are 2.2.2's exact strings, read from its
 * `src/inspect/server.ts` run on its own classes.
 */
import { describe, expect, test } from "bun:test";
import util from "node:util";
import {
    BoundExcluded,
    BoundIncluded,
    DateTime,
    Decimal,
    Duration,
    FileRef,
    GeometryCollection,
    GeometryLine,
    GeometryMultiLine,
    GeometryMultiPoint,
    GeometryMultiPolygon,
    GeometryPoint,
    GeometryPolygon,
    Range,
    RecordId,
    RecordIdRange,
    StringRecordId,
    Table,
    Uuid,
} from "@surrealdb/sqon";
import { BoundQuery, surql } from "../../../../sdk/src/BoundQuery.ts";

const point = (x: number, y: number) => new GeometryPoint([x, y]);
const line = new GeometryLine([point(1, 2), point(3, 4)]);
const ring = () => new GeometryLine([point(0, 0), point(0, 1), point(1, 1), point(0, 0)]);

const cases: readonly (readonly [string, unknown, string])[] = [
    ["DateTime", new DateTime("2024-01-02T03:04:05.123Z"), "2024-01-02T03:04:05.123Z"],
    ["Decimal", new Decimal("1.50"), "1.5dec"],
    ["Duration", new Duration("1h30m"), "1h30m"],
    ["FileRef", new FileRef("bucket", "/a/b.txt"), 'f"bucket:/a/b.txt"'],
    ["GeometryPoint", point(1, 2), "(1, 2)"],
    ["GeometryLine", line, "Line[(1, 2) → (3, 4)]"],
    ["GeometryPolygon", new GeometryPolygon([ring()]), "Polygon[\n  Ring(4 pts)\n]"],
    [
        "GeometryMultiPoint",
        new GeometryMultiPoint([point(1, 2), point(3, 4)]),
        "MultiPoint[(1, 2), (3, 4)]",
    ],
    ["GeometryMultiLine", new GeometryMultiLine([line]), "MultiLine[\n  Line(2 pts)\n]"],
    [
        "GeometryMultiPolygon",
        new GeometryMultiPolygon([new GeometryPolygon([ring()])]),
        "MultiPolygon[\n  Polygon(1 ring)\n]",
    ],
    [
        "GeometryCollection",
        new GeometryCollection([point(1, 2), line]),
        "Collection[\n  (1, 2), \n  Line(2 pts)\n]",
    ],
    ["Range", new Range(new BoundIncluded(1), new BoundExcluded(5)), "1..5"],
    [
        "RecordIdRange",
        new RecordIdRange("person", new BoundIncluded(1), new BoundExcluded(5)),
        "person:1..5",
    ],
    ["RecordId", new RecordId("person", "tobie"), "person:tobie"],
    ["StringRecordId", new StringRecordId("person:tobie"), "person:tobie"],
    ["Table", new Table("person"), "person"],
    [
        "Uuid",
        new Uuid("0189b4a4-1a2b-7c3d-8e4f-0123456789ab"),
        'u"0189b4a4-1a2b-7c3d-8e4f-0123456789ab"',
    ],
];

describe("util.inspect of a value", () => {
    for (const [name, value, expected] of cases) {
        test(`${name} renders as 2.2.2 rendered it`, () => {
            expect(util.inspect(value)).toBe(expected);
        });
    }

    test("a geometry deeper than the default depth lists its members, as 2.2.2 did", () => {
        expect(util.inspect(new GeometryMultiLine([line]), { depth: 3 })).toBe(
            "MultiLine[\n  Line[(1, 2) → (3, 4)]\n]",
        );
    });

    test("with colours, a record id is bright blue and a date-time bright purple", () => {
        expect(util.inspect(new RecordId("person", "tobie"), { colors: true })).toBe(
            "\x1b[94mperson:tobie\x1b[0m",
        );
        expect(util.inspect(new DateTime("2024-01-02T03:04:05.123Z"), { colors: true })).toBe(
            "\x1b[95m2024-01-02T03:04:05.123Z\x1b[0m",
        );
    });

    test("a nested member is coloured once, by the outer value", () => {
        expect(util.inspect(new GeometryMultiLine([line]), { colors: true, depth: 3 })).toBe(
            "\x1b[93mMultiLine[\n  Line[(1, 2) → (3, 4)]\n]\x1b[0m",
        );
    });
});

// 2.2.2's `src/inspect/server.ts` rendered a `BoundQuery` as its text, then, when it had any, each
// binding under `--- Variables ---`, a value of several lines prefixed on each line, all dimmed
// with colours. These strings follow that code as read; they were not produced by running 2.2.2.
describe("util.inspect of a BoundQuery", () => {
    test("BoundQuery renders its text and its variables, as 2.2.2 rendered it", () => {
        const query = new BoundQuery("SELECT * FROM $tb WHERE age > $min", {
            tb: new Table("person"),
            min: 18,
        });
        expect(util.inspect(query)).toBe(
            "SELECT * FROM $tb WHERE age > $min\n--- Variables ---\n-- $tb = person\n-- $min = 18",
        );
    });

    test("an interpolated value is listed by its generated name", () => {
        expect(util.inspect(surql`SELECT * FROM ${new RecordId("person", "tobie")}`)).toBe(
            "SELECT * FROM $bind__0\n--- Variables ---\n-- $bind__0 = person:tobie",
        );
    });

    test("a query without bindings is its text alone", () => {
        expect(util.inspect(new BoundQuery("RETURN 1"))).toBe("RETURN 1");
    });

    test("each line of a value of several lines is prefixed", () => {
        const query = new BoundQuery("RETURN $v", { v: { a: "x".repeat(40), b: "y".repeat(40) } });
        expect(util.inspect(query)).toBe(
            `RETURN $v\n--- Variables ---\n-- $v = {\n--   a: '${"x".repeat(40)}',\n--   b: '${"y".repeat(40)}'\n-- }`,
        );
    });

    test("with colours, the variables are dimmed", () => {
        expect(util.inspect(new BoundQuery("RETURN $n", { n: 1 }), { colors: true })).toBe(
            "RETURN $n\n\x1b[2m--- Variables ---\x1b[0m\n\x1b[2m-- $n = \x1b[33m1\x1b[39m\x1b[0m",
        );
    });
});

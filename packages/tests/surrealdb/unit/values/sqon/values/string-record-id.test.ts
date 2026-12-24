/**
 * Ported from 2.x `packages/tests/surrealdb/unit/sqon/values/string-record-id.test.ts`, against
 * `@surrealdb/sqon`.
 */
import { describe, expect, test } from "bun:test";
import {
    DateTime,
    InvalidRecordIdError,
    RecordId,
    StringRecordId,
    TextCodec,
    toSurqlString,
} from "@surrealdb/sqon";

describe("StringRecordId", () => {
    test("construct from string", () => {
        const srid = new StringRecordId("users:bob");
        expect(srid.toString()).toBe("users:bob");
    });

    test("construct from StringRecordId", () => {
        const original = new StringRecordId("users:bob");
        const cloned = new StringRecordId(original);
        expect(cloned.toString()).toBe("users:bob");
    });

    test("construct from RecordId", () => {
        const rid = new RecordId("users", "bob");
        const srid = new StringRecordId(rid);
        expect(srid.toString()).toBe(rid.toString());
    });

    test("record keys use the native record grammar inside arrays and objects", () => {
        const inner = new RecordId("entry", "1foo");
        const date = new DateTime("2024-01-02T03:04:05.123456789Z");
        const id = new RecordId("reading", [inner, date, "entry:foo", { nested: inner }]);
        const text = new StringRecordId(id).toString();
        expect(text).toBe(
            'reading:[ entry:1foo, d"2024-01-02T03:04:05.123456789Z", s"entry:foo", { "nested": entry:1foo } ]',
        );
        expect(id.equals(TextCodec.parseRecordId(text))).toBe(true);
        expect(id.equals(TextCodec.parseRecordId(toSurqlString(id)))).toBe(true);
        expect(toSurqlString([inner])).toBe('[ r"entry:1foo" ]');
        expect(toSurqlString(inner)).toBe('r"entry:1foo"');
    });

    test("a native compound literal escapes each component only once", () => {
        const owner = new RecordId("full name", "O'Brien");
        const date = new DateTime("2024-01-02T03:04:05.123456789Z");
        for (const id of [
            new RecordId("book entries", [owner, date, "C:\\docs"]),
            new RecordId("reading", { owner, date, name: 'Ada "AJ" Smith' }),
        ]) {
            expect(toSurqlString(id)).toBe(id.toString());
            expect(id.equals(TextCodec.parseRecordId(toSurqlString(id)))).toBe(true);
        }
        expect(toSurqlString(new StringRecordId("entry:1foo"))).toBe('r"entry:1foo"');
    });

    test("a plain record key with no inherited properties is written as an object", () => {
        const key = { city: "New York", inner: new RecordId("area", "west") };
        Object.setPrototypeOf(key, null);
        const id = new RecordId("postal", key);
        const literal = toSurqlString(id);
        expect(literal).toBe('postal:{ "city": s"New York", "inner": area:west }');
        expect(id.equals(TextCodec.parseRecordId(literal))).toBe(true);
    });

    test("rejects non-string", () => {
        // @ts-expect-error a record id's text is text; the guard below is for a caller with no types
        expect(() => new StringRecordId(123)).toThrow(InvalidRecordIdError);
    });

    test("equals", () => {
        const a = new StringRecordId("users:bob");
        const b = new StringRecordId("users:bob");
        const c = new StringRecordId("users:alice");
        expect(a.equals(b)).toBe(true);
        expect(a.equals(c)).toBe(false);
        expect(a.equals("users:bob")).toBe(false);
    });
});

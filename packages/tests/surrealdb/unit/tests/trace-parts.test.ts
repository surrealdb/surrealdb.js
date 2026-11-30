/**
 * D37's owed cases: each part of a trace whose id is not a record id is dropped on its own, so a
 * reader that went back to casting one part fails here. `unit/client/trace.test.ts` holds the
 * edge, its ends, a referenced record and a subscription; these are the referrer, a link's
 * record and a link's target.
 */
import { describe, expect, test } from "bun:test";
import { RecordId } from "@surrealdb/sqon";
import { readTrace } from "../../../../sdk/src/Trace.ts";

const a = new RecordId("person", "a");
const b = new RecordId("person", "b");

describe("a trace's parts that are not record ids", () => {
    test("a reference whose referrer is not a record id is dropped", () => {
        expect(
            readTrace({
                references: [
                    [a, b],
                    ["person:a", b],
                ],
            })?.references,
        ).toEqual([{ referrer: a, referenced: b }]);
    });

    test("a link whose record is not a record id is dropped", () => {
        expect(
            readTrace({
                links: [
                    [a, "friend", b],
                    ["person:a", "friend", b],
                ],
            })?.links,
        ).toEqual([{ record: a, field: "friend", target: b }]);
    });

    test("a link whose target is not a record id is dropped", () => {
        expect(
            readTrace({
                links: [
                    [a, "friend", b],
                    [a, "friend", "person:b"],
                ],
            })?.links,
        ).toEqual([{ record: a, field: "friend", target: b }]);
    });
});

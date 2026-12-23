/**
 * `dedupeTrace` on every part of a trace that it dedupes, not only the relations: the row of
 * `dedupeTrace` in `v3/PARITY.md` leans on it. Each part is keyed by every field of its entry,
 * so two entries that differ in one field are both kept.
 */
import { describe, expect, test } from "bun:test";
import { RecordId, Uuid } from "@surrealdb/sqon";
import fc from "fast-check";
import { dedupeTrace, type QueryTrace } from "../../../../sdk/src/Trace.ts";

const a = new RecordId("person", "a");
const b = new RecordId("person", "b");
const c = new RecordId("person", "c");
const u = (n: number) => new Uuid(`00000000-0000-4000-8000-00000000000${n}`);

describe("dedupeTrace", () => {
    test("each part keeps an entry once, by every field of it, in the order it first came", () => {
        const trace: QueryTrace = {
            references: [
                { referrer: a, referenced: b },
                { referrer: a, referenced: c },
                { referrer: a, referenced: b },
            ],
            links: [
                { record: a, field: "friend", target: b },
                { record: a, field: "enemy", target: b },
                { record: a, field: "friend", target: c },
                { record: a, field: "friend", target: b },
            ],
            subscriptions: [u(1), u(2), u(1)],
            variables: { x: 1 },
            partial: true,
        };
        expect(dedupeTrace(trace)).toEqual({
            references: [
                { referrer: a, referenced: b },
                { referrer: a, referenced: c },
            ],
            links: [
                { record: a, field: "friend", target: b },
                { record: a, field: "enemy", target: b },
                { record: a, field: "friend", target: c },
            ],
            subscriptions: [u(1), u(2)],
            variables: { x: 1 },
            partial: true,
        });
    });

    test("any trace of references and links: once each, every distinct one kept, the input unchanged", () => {
        const id = fc.constantFrom(a, b, c);
        const traceOf = fc.record({
            references: fc.array(fc.record({ referrer: id, referenced: id }), { maxLength: 10 }),
            links: fc.array(
                fc.record({ record: id, field: fc.constantFrom("x", "y"), target: id }),
                { maxLength: 10 },
            ),
        });
        fc.assert(
            fc.property(traceOf, (trace) => {
                const before = JSON.stringify(trace);
                const deduped = dedupeTrace(trace);
                const refKey = (r: { referrer: RecordId; referenced: RecordId }) =>
                    `${r.referrer}|${r.referenced}`;
                const linkKey = (l: { record: RecordId; field: string; target: RecordId }) =>
                    `${l.record}|${l.field}|${l.target}`;
                expect((deduped.references ?? []).map(refKey)).toEqual([
                    ...new Set(trace.references.map(refKey)),
                ]);
                expect((deduped.links ?? []).map(linkKey)).toEqual([
                    ...new Set(trace.links.map(linkKey)),
                ]);
                expect(JSON.stringify(trace)).toBe(before);
            }),
        );
    });
});

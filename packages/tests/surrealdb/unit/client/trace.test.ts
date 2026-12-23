/**
 * Traces (SurrealDB 4.0's `trace` option of `query`, 2.2.2's `Query#trace`): what a type cannot
 * show. The reader keeps only an entry whose ids are `RecordId`s, where 2.2.2 cast each entry,
 * and `dedupeTrace` keeps each entry once, in the order it first came. `queryTraced` sends the
 * kinds asked for, in the server's order, and on a server before 4.0 sends nothing.
 */
import { describe, expect, test } from "bun:test";
import { Duration, RecordId, Uuid } from "@surrealdb/sqon";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import fc from "fast-check";
import { queryable } from "../../../../sdk/src/Query.ts";
import type { Route } from "../../../../sdk/src/Route.ts";
import {
    dedupeTrace,
    type QueryTrace,
    readTrace,
    TRACE_KINDS,
    traceKindsOf,
} from "../../../../sdk/src/Trace.ts";
import { ok, scripted } from "./scripted.ts";

const errorOf = <A, E>(exit: Exit.Exit<A, E>) => {
    if (Exit.isSuccess(exit)) throw new Error("expected a failure");
    const found = Cause.findErrorOption(exit.cause);
    if (found._tag === "None") throw new Error(Cause.pretty(exit.cause));
    return found.value;
};

const a = new RecordId("person", "a");
const b = new RecordId("person", "b");
const e = new RecordId("knows", 1);

describe("reading a trace off the wire", () => {
    test("keeps each part's tuples whose ids are record ids, and nothing else", () => {
        const sent = { x: 1 };
        const trace = readTrace({
            relations: [[a, e, b], [null, e, undefined], ["not-an-id", "edge", b], "garbage"],
            references: [
                [a, b],
                [a, "b"],
            ],
            links: [
                [a, "friend", b],
                [a, 1, b],
            ],
            variables: sent,
            subscriptions: [new Uuid("00000000-0000-4000-8000-000000000000"), "x"],
            partial: true,
            truncated: ["links", "future-kind"],
        });
        expect(trace).toEqual({
            relations: [{ in: a, edge: e, out: b }, { edge: e }],
            references: [{ referrer: a, referenced: b }],
            links: [{ record: a, field: "friend", target: b }],
            variables: { x: 1 },
            subscriptions: [new Uuid("00000000-0000-4000-8000-000000000000")],
            partial: true,
            truncated: ["links"],
        });
        // The variables are the trace's own, and neither it nor they can be written.
        expect(trace?.variables).not.toBe(sent);
        expect(Object.isFrozen(trace)).toBe(true);
        expect(Object.isFrozen(trace?.variables)).toBe(true);
    });

    test("anything that is not a trace, or holds nothing, is none", () => {
        for (const raw of [undefined, null, 1, [], {}, { relations: [] }, { partial: false }]) {
            expect(readTrace(raw)).toBeUndefined();
        }
    });

    test("the kinds asked for are in the server's order, once each, and none asks for all", () => {
        expect(TRACE_KINDS).toEqual([
            "relations",
            "references",
            "links",
            "variables",
            "subscriptions",
        ]);
        expect(traceKindsOf([])).toEqual([...TRACE_KINDS]);
        expect(traceKindsOf(["links", "relations", "links"])).toEqual(["relations", "links"]);
    });
});

describe("dedupeTrace", () => {
    const id = fc.constantFrom(a, b, e);
    const relation = fc.record({ in: id, edge: id, out: id });
    const traceOf = fc.record({ relations: fc.array(relation, { maxLength: 12 }) });

    test("keeps each entry once, in the order it first came, and changes nothing given", () => {
        fc.assert(
            fc.property(traceOf, (trace: QueryTrace) => {
                const before = JSON.stringify(trace);
                const deduped = dedupeTrace(trace);
                const key = (r: { in?: RecordId; edge: RecordId; out?: RecordId }) =>
                    `${r.in}|${r.edge}|${r.out}`;
                const keys = (deduped.relations ?? []).map(key);
                // Once each.
                expect(new Set(keys).size).toBe(keys.length);
                // Every entry is kept, in the order of its first coming.
                const firsts = [...new Set((trace.relations ?? []).map(key))];
                expect(keys).toEqual(firsts);
                // Idempotent, and the input is not changed.
                expect(dedupeTrace(deduped)).toEqual(deduped);
                expect(JSON.stringify(trace)).toBe(before);
            }),
        );
    });
});

describe("queryTraced", () => {
    const routeOn = (transport: Route["transport"]): Route => ({
        transport,
        session: undefined,
        transaction: undefined,
        admit: Effect.void,
    });

    const unreported = {
        recordsReceived: -1,
        bytesReceived: -1,
        recordsScanned: -1,
        bytesScanned: -1,
    };
    test("asks for the kinds and gives each statement's answer its trace", async () => {
        const { transport, calls } = scripted(() =>
            Effect.succeed([
                { ...ok([b]), trace: { relations: [[a, e, b]] } },
                { status: "ERR", time: "1ms", result: "no", kind: "Thrown" },
            ]),
        );
        const answers = await Effect.runPromise(
            queryable<never>(routeOn(transport)).queryTraced(
                "SELECT ->knows->person FROM $a; THROW 'no'",
                {
                    bindings: { a },
                    kinds: ["links", "relations"],
                },
            ),
        );
        expect(calls[0]?.params).toEqual([
            "SELECT ->knows->person FROM $a; THROW 'no'",
            { a },
            { trace: ["relations", "links"] },
        ]);
        expect(answers[0]).toEqual({
            ok: true,
            value: [b],
            stats: { ...unreported, duration: Duration.parseFloat("1ms") },
            trace: { relations: [{ in: a, edge: e, out: b }] },
        });
        expect(answers[1]).toMatchObject({ ok: false, error: { _tag: "SurrealThrownError" } });
        expect(answers[1]).not.toHaveProperty("trace");
    });

    test("on a server before 4.0 it fails with its version, and sends no query", async () => {
        const script = scripted(() => Effect.succeed("surrealdb-3.3.4"));
        const transport = { ...script.transport, supports: () => false };
        const exit = await Effect.runPromiseExit(
            queryable<never>(routeOn(transport)).queryTraced("RETURN 1"),
        );
        expect(errorOf(exit)).toMatchObject({
            _tag: "SurrealUnsupportedFeatureError",
            feature: "query-trace",
            version: "surrealdb-3.3.4",
        });
        expect(script.calls.map((call) => call.method)).toEqual(["version"]);
    });
});

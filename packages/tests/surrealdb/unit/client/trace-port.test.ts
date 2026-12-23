/**
 * Ported from `packages/tests/surrealdb/unit/streaming/trace.test.ts` of 2.2.2, its "trace kinds",
 * "parsing a trace" and "collecting and deduplicating" sections and its buffered cases, each by
 * its 2.x name. `normalizeTraceKinds` is `traceKindsOf`, `parseTrace` is `readTrace`,
 * `Query#trace()` is `queryTraced`'s `kinds`, on the scripted transport.
 *
 * A kind that does not exist is a type: `kinds` takes only a `TraceKind`
 * (`typecheck/client/answers.ts`: `badKind`). The `gql` method is not a query that takes options:
 * `queryTraced` sends `query` alone. The cases of a trace on a stream's frames, and
 * `mergeTraces`, which joined a statement's frames, are in `stream-trace.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { RecordId, Uuid } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import { queryable } from "../../../../sdk/src/Query.ts";
import type { Route } from "../../../../sdk/src/Route.ts";
import { dedupeTrace, readTrace, TRACE_KINDS, traceKindsOf } from "../../../../sdk/src/Trace.ts";
import { ok, scripted } from "./scripted.ts";

const post1 = new RecordId("post", 1);
const post2 = new RecordId("post", 2);
const tagged = (key: string) => new RecordId("tagged", key);
const rust = new RecordId("tag", "rust");
const tobie = new RecordId("person", "tobie");

const routeOn = (transport: Route["transport"]): Route => ({
    transport,
    session: undefined,
    transaction: undefined,
    admit: Effect.void,
});

describe("trace kinds (2.x unit/streaming/trace.test.ts)", () => {
    test("none asks for every kind, in a fixed order", () => {
        expect(traceKindsOf([])).toEqual([
            "relations",
            "references",
            "links",
            "variables",
            "subscriptions",
        ]);
        expect(traceKindsOf([])).toEqual([...TRACE_KINDS]);
    });

    test("named kinds are ordered and not repeated", () => {
        expect(traceKindsOf(["links", "relations", "links"])).toEqual(["relations", "links"]);
    });

    test("a call asks for them in its options, and one which does not sends none", async () => {
        const { transport, calls } = scripted(() => Effect.succeed([ok(1)]));
        const db = queryable<never>(routeOn(transport));
        await Effect.runPromise(db.query("SELECT * FROM post", { bindings: { a: 1 } }));
        await Effect.runPromise(
            db.queryTraced("SELECT * FROM post", { bindings: { a: 1 }, kinds: ["links"] }),
        );
        expect(calls.map((call) => call.params)).toEqual([
            ["SELECT * FROM post", { a: 1 }],
            ["SELECT * FROM post", { a: 1 }, { trace: ["links"] }],
        ]);
    });
});

describe("parsing a trace (2.x unit/streaming/trace.test.ts)", () => {
    test("tuples become named entries, and what is empty is left out", () => {
        const subscription = Uuid.v4();
        const trace = readTrace({
            relations: [
                [post1, tagged("a"), rust],
                [undefined, tagged("b"), undefined],
            ],
            references: [[post1, post2]],
            links: [[post1, "author", tobie]],
            variables: { x: 1 },
            subscriptions: [subscription],
            partial: true,
            truncated: ["links", "nonsense"],
        });
        expect(trace?.relations).toEqual([
            { in: post1, edge: tagged("a"), out: rust },
            { edge: tagged("b") },
        ]);
        expect(trace?.references).toEqual([{ referrer: post1, referenced: post2 }]);
        expect(trace?.links).toEqual([{ record: post1, field: "author", target: tobie }]);
        expect(trace?.variables).toEqual({ x: 1 });
        expect(trace?.subscriptions).toEqual([subscription]);
        expect(trace?.partial).toBe(true);
        expect(trace?.truncated).toEqual(["links"]);
    });

    test("nothing, or nothing in it, is no trace", () => {
        expect(readTrace(undefined)).toBeUndefined();
        expect(readTrace(null)).toBeUndefined();
        expect(readTrace([])).toBeUndefined();
        expect(readTrace({ relations: [], variables: {}, partial: false })).toBeUndefined();
    });
});

describe("collecting and deduplicating (2.x unit/streaming/trace.test.ts)", () => {
    test("deduplicating keeps the first of each entry, by its ids", () => {
        const deduped = dedupeTrace({
            relations: [
                { in: post1, edge: tagged("a"), out: rust },
                { in: post1, edge: tagged("a"), out: rust },
                { in: post2, edge: tagged("b"), out: rust },
                { edge: tagged("a"), out: rust },
            ],
            links: [
                { record: post1, field: "author", target: tobie },
                { record: post1, field: "author", target: tobie },
                { record: post1, field: "editor", target: tobie },
            ],
            references: [
                { referrer: post1, referenced: post2 },
                { referrer: post1, referenced: post2 },
            ],
        });
        expect(deduped.relations).toHaveLength(3);
        expect(deduped.links).toHaveLength(2);
        expect(deduped.references).toHaveLength(1);
    });
});

describe("Query.trace() (2.x unit/streaming/trace.test.ts)", () => {
    test("asks the engine for the kinds, in order, and for every kind with none named", async () => {
        const { transport, calls } = scripted(() => Effect.succeed([ok(1)]));
        const db = queryable<never>(routeOn(transport));
        await Effect.runPromise(db.queryTraced("RETURN 1", { kinds: ["links", "relations"] }));
        await Effect.runPromise(db.queryTraced("RETURN 1"));
        expect(calls.map((call) => call.params?.[2])).toEqual([
            { trace: ["relations", "links"] },
            { trace: [...TRACE_KINDS] },
        ]);
    });

    test("responses() has none for a statement which failed, and none for one which has none", async () => {
        const { transport } = scripted(() =>
            Effect.succeed([
                ok(1),
                // A failed statement whose entry carries a trace still has none, as in 2.2.2.
                {
                    status: "ERR",
                    time: "1ms",
                    result: "no",
                    kind: "Thrown",
                    trace: { variables: { x: 1 } },
                },
                { ...ok(2), trace: { variables: { y: 2 } } },
            ]),
        );
        const answers = await Effect.runPromise(
            queryable<never>(routeOn(transport)).queryTraced("RETURN 1; THROW 'no'; RETURN 2"),
        );
        expect(answers[0]).not.toHaveProperty("trace");
        expect(answers[1]?.ok).toBe(false);
        expect(answers[1]).not.toHaveProperty("trace");
        // The control: an answered statement keeps its trace.
        expect(answers[2]).toHaveProperty("trace", { variables: { y: 2 } });
    });

    test("a query which asked for none returns the same frames and responses as ever", async () => {
        const { transport, calls } = scripted(() => Effect.succeed([ok(1)]));
        const answers = await Effect.runPromise(
            queryable<never>(routeOn(transport)).queryAnswers("RETURN 1"),
        );
        expect(answers[0]).not.toHaveProperty("trace");
        expect(calls[0]?.params).toEqual(["RETURN 1", {}]);
    });
});

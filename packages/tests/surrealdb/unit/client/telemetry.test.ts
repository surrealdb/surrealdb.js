/**
 * Run-time tests of the spans: what a span records, which a type cannot show. That a span is named
 * from one list and that nothing it takes can hold a value are proved in
 * `typecheck/client/telemetry.ts`.
 */
import { describe, expect, test } from "bun:test";
import { RecordId, Table } from "@surrealdb/sqon";
import { Effect } from "effect";
import { Database, Namespace } from "../../../../sdk/src/Brand.ts";
import { annotate, attributesOf, operation } from "../../../../sdk/src/telemetry.ts";

/** Runs an operation and reads the span it ran in. */
const spanOf = (body: (secret: string) => Effect.Effect<void>) => {
    const traced = operation("create")(function* (secret: string) {
        yield* body(secret);
        return yield* Effect.currentSpan;
    });
    return Effect.runPromise(traced("a binding that must not appear"));
};

describe("each public operation runs in its own span", () => {
    test("the span is named for the operation, is a client span, and says what it is", async () => {
        const span = await spanOf(() => Effect.void);
        expect(span.name).toBe("surrealdb.create");
        expect(span.kind).toBe("client");
        expect(Object.fromEntries(span.attributes)).toEqual({
            "db.system.name": "surrealdb",
            "db.operation.name": "create",
        });
    });

    test("a call adds the names it has, and never a binding, content or id", async () => {
        const span = await spanOf(() =>
            annotate({
                target: new RecordId("person", "ada"),
                namespace: Namespace("app"),
                database: Database("main"),
            }),
        );
        const attributes = Object.fromEntries(span.attributes);
        expect(attributes).toEqual({
            "db.system.name": "surrealdb",
            "db.operation.name": "create",
            "db.collection.name": "person",
            "db.namespace": "app",
            "surrealdb.database": "main",
        });
        const written = JSON.stringify(attributes);
        expect(written).not.toContain("ada");
        expect(written).not.toContain("a binding that must not appear");
    });

    test("only the fields of a target are read, whatever else the object holds", () => {
        // A wider object passes where a target is wanted, as a variable of a wider type does.
        const wider = { target: new Table("person"), statements: 3, content: { name: "ada" } };
        expect(attributesOf(wider)).toEqual({
            "db.collection.name": "person",
            "db.operation.batch.size": 3,
        });
    });

    test("annotating outside a span does nothing and does not fail", async () => {
        await Effect.runPromise(annotate({ statements: 1 }));
    });
});

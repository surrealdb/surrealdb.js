/**
 * 2.2.2's `packages/tests/surrealdb/unit/utilities/merge-bindings.test.ts`, ported to the 3.0
 * form of `mergeBindings` (ruling 18): it gives the merged bindings instead of changing `target`,
 * and fails with `SurrealEncodeError` instead of throwing (decision 25).
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { mergeBindings } from "../../../../sdk/src/index.ts";

const merged = (target: Record<string, unknown>, source: Record<string, unknown>) =>
    Effect.runSync(mergeBindings(target, source));

describe("mergeBindings", () => {
    test("merges non-overlapping bindings", () => {
        const target = { a: 1 };
        expect(merged(target, { b: 2, c: 3 })).toEqual({ a: 1, b: 2, c: 3 });
        // The caller's object is not changed.
        expect(target).toEqual({ a: 1 });
    });

    test("merges into empty target", () => {
        expect(merged({}, { a: 1 })).toEqual({ a: 1 });
    });

    test("merges empty source", () => {
        expect(merged({ a: 1 }, {})).toEqual({ a: 1 });
    });

    test("fails on conflicting key", () => {
        const exit = Effect.runSyncExit(mergeBindings({ x: 1 }, { x: 2 }));
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" && found.value).toMatchObject({
            _tag: "SurrealEncodeError",
            path: "bindings.x",
            cause: { reason: "binding-conflict", name: "x" },
        });
    });

    test("fails on a key both hold with one value, as 2.2.2 refused it", () => {
        const exit = Effect.runSyncExit(mergeBindings({ x: 1 }, { x: 1 }));
        expect(Exit.isFailure(exit)).toBe(true);
    });

    test("gives frozen bindings", () => {
        expect(Object.isFrozen(merged({ a: 1 }, { b: 2 }))).toBe(true);
    });
});

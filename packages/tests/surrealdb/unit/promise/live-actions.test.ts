/**
 * The facade gives the core's `LIVE_ACTIONS`, the one list, not a copy (2.2.2's export, kept by
 * ruling), with the `LiveAction` type it names.
 */
import { describe, expect, test } from "bun:test";
import { LIVE_ACTIONS as coreActions } from "@surrealdb/effect";
import { LIVE_ACTIONS, type LiveAction } from "@surrealdb/effect/promise";

describe("LIVE_ACTIONS through the facade", () => {
    test("is the core's list itself", () => {
        expect(LIVE_ACTIONS).toBe(coreActions);
        const actions: ReadonlyArray<LiveAction> = LIVE_ACTIONS;
        expect(actions).toEqual(["CREATE", "UPDATE", "DELETE", "GAP"]);
    });
});

/**
 * Ported from `packages/tests/surrealdb/unit/schema-validation.test.ts` of 2.2.2, its "run()
 * schemas" section, each case by its 2.x name, on the scripted transport. `returns()` is `run`'s
 * `decoder`, a Standard Schema here as in 2.x, and a refused result is `SurrealDecodeError`
 * (decision 25). `args()` has no 3.0 form: a call's arguments are checked by a typed statement's
 * `bind` (decision 11, row `RunPromise#args`), so its two cases are not ported. Nor is "schemas
 * survive other chained methods": there is no chain, only an options object (decision 9).
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as StandardSchema from "effect/StandardSchema";
import { queryable } from "../../../../sdk/src/Query.ts";
import type { Route } from "../../../../sdk/src/Route.ts";
import { ok, scripted } from "./scripted.ts";

const routeOn = (transport: Route["transport"]): Route => ({
    transport,
    session: undefined,
    transaction: undefined,
    admit: Effect.void,
});

/** A client whose server answers every call with `result`. */
const answering = (result: unknown) => {
    const script = scripted(() => Effect.succeed([ok(result)]));
    return { db: queryable<never>(routeOn(script.transport)), calls: script.calls };
};

const aNumber: StandardSchema.StandardSchemaV1<unknown, number> = {
    "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) =>
            typeof value === "number"
                ? { value }
                : { issues: [{ message: "expected a number", path: ["x"] }] },
    },
};

describe("run() schemas (2.x unit/schema-validation.test.ts)", () => {
    test("returns() types and validates the result", async () => {
        const sum: number = await Effect.runPromise(
            answering(3).db.run("fn::add", [1, 2], { decoder: aNumber }),
        );
        expect(sum).toBe(3);
        const exit = await Effect.runPromiseExit(
            answering("three").db.run("fn::add", [1, 2], { decoder: aNumber }),
        );
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" ? found.value._tag : "none").toBe("SurrealDecodeError");
    });

    test("an asynchronous schema is awaited", async () => {
        const later: StandardSchema.StandardSchemaV1<unknown, number> = {
            "~standard": {
                version: 1,
                vendor: "test",
                validate: async (value) =>
                    typeof value === "number"
                        ? { value }
                        : { issues: [{ message: "expected a number" }] },
            },
        };
        expect(
            await Effect.runPromise(answering(3).db.run("fn::add", [1, 2], { decoder: later })),
        ).toBe(3);
    });
});

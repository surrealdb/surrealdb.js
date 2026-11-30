/**
 * `run(name, args, { decoder })` (2.2.2's `RunPromise#returns`): the function's answer is what
 * the decoder makes of it, and an answer the decoder refuses fails as `SurrealDecodeError`.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { queryable } from "../../../../sdk/src/Query.ts";
import type { Route } from "../../../../sdk/src/Route.ts";
import { ok, scripted } from "../client/scripted.ts";

const answering = (result: unknown) => {
    const { transport } = scripted(() => Effect.succeed([ok(result)]));
    const route: Route = {
        transport,
        session: undefined,
        transaction: undefined,
        admit: Effect.void,
    };
    return queryable<never>(route);
};

describe("run with a decoder", () => {
    test("answers what the decoder makes of the result, and fails with what it refuses", async () => {
        const decoder = Schema.Struct({ total: Schema.Number });
        const got = await Effect.runPromise(
            answering({ total: 3 }).run("fn::sum", [1, 2], { decoder }),
        );
        expect(got).toEqual({ total: 3 });
        const exit = await Effect.runPromiseExit(
            answering({ total: "three" }).run("fn::sum", [1, 2], { decoder }),
        );
        const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined;
        expect(error?._tag === "Some" ? error.value._tag : undefined).toBe("SurrealDecodeError");
    });
});

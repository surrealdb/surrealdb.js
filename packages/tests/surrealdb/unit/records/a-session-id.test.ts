/**
 * `SurrealSession#session` of 2.2.2 as `id`: the connection's own session has none, and each
 * session `newSession` or `fork` makes has its own, the one the transport attached.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import * as TestTransport from "../../../../sdk/src/testing/TestTransport.ts";

describe("a session's id", () => {
    test("the connection's own has none; each new session and fork has its own, the one attached", async () => {
        const layer = Surreal.layer().pipe(Layer.provideMerge(TestTransport.layer()));
        const exit = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const first = yield* db.newSession();
                    const second = yield* db.newSession();
                    const forked = yield* first.fork;
                    return [db.id, first.id, second.id, forked.id];
                }),
            ).pipe(Effect.provide(layer)),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        const [own, ...made] = exit.value;
        expect(own).toBeUndefined();
        expect(made.map(String)).toEqual(["session-1", "session-2", "session-3"]);
    });
});

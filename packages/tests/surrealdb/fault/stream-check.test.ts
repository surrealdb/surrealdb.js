/**
 * A streamed query carries its session's check to the transport (decision 33): one that waited
 * for a connection while its session was detached is never written. The route's check is typed;
 * that the stream hands it on is behaviour, so this runs the client over the scripted transport.
 */
import { describe, expect, test } from "bun:test";
import { Surreal } from "@surrealdb/effect";
import { layer, type Script, TestTransport } from "@surrealdb/effect/testing";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

const script: Script = {
    query: () => Effect.succeed([{ status: "OK", result: [1, 2, 3] }]),
};

const client = Layer.provideMerge(Surreal.layer(), layer({ script }));

const settle = Effect.gen(function* () {
    for (let turn = 0; turn < 32; turn++) yield* Effect.yieldNow;
});

describe("a streamed query after its session was detached", () => {
    for (const name of ["queryRows", "queryStream"] as const) {
        test(`${name} that waited for a connection is not written`, async () => {
            const result = await Effect.runPromise(
                Effect.scoped(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const controls = yield* TestTransport;
                        const scope = yield* Scope.make();
                        const session = yield* Scope.provide(db.newSession(), scope);
                        yield* controls.disconnect;
                        const reader = yield* Effect.forkScoped(
                            Effect.exit(
                                name === "queryRows"
                                    ? Stream.runCollect(session.queryRows("CREATE person"))
                                    : Stream.runCollect(session.queryStream("CREATE person")),
                            ),
                        );
                        yield* settle;
                        // Detaching marks the session closed at once; its detach waits too.
                        yield* Effect.forkScoped(Scope.close(scope, Exit.void));
                        yield* settle;
                        yield* controls.connect;
                        yield* settle;
                        const exit = yield* Fiber.join(reader);
                        const received = yield* controls.received;
                        return {
                            exit,
                            queries: received.filter((entry) => entry.call.method === "query"),
                        };
                    }).pipe(Effect.provide(Layer.merge(client, TestClock.layer()))),
                ),
            );
            expect(Exit.isFailure(result.exit)).toBe(true);
            expect(result.queries).toEqual([]);
        });
    }
});

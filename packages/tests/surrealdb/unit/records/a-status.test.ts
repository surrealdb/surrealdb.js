/**
 * `Surreal#subscribe` of 2.2.2 as `status.changes`: when a background start fails, a reader that
 * was already watching is given `closed`, though the transport's own status did not change.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Namespace } from "../../../../sdk/src/Brand.ts";
import { SurrealQueryError } from "../../../../sdk/src/errors.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import * as TestTransport from "../../../../sdk/src/testing/TestTransport.ts";

const settle = Effect.gen(function* () {
    for (let turn = 0; turn < 16; turn++) yield* Effect.yieldNow;
});

describe("status.changes after a background start", () => {
    test("a reader watching when the start fails is given closed", async () => {
        const layer = Surreal.layer({ startup: "background", namespace: Namespace("n") }).pipe(
            Layer.provideMerge(
                TestTransport.layer({
                    script: {
                        use: () =>
                            Effect.andThen(
                                Effect.sleep("1 second"),
                                Effect.fail(
                                    new SurrealQueryError({
                                        message: "refused",
                                        code: 0,
                                        details: undefined,
                                        statement: undefined,
                                    }),
                                ),
                            ),
                    },
                }),
            ),
        );
        const seen = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const all: Array<string> = [];
                    const reader = yield* Effect.forkScoped(
                        Stream.runForEach(db.status.changes, (status) =>
                            Effect.sync(() => {
                                all.push(status);
                            }),
                        ),
                    );
                    yield* settle;
                    yield* TestClock.adjust("2 seconds");
                    yield* settle;
                    yield* Fiber.interrupt(reader);
                    return all;
                }),
            ).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())),
        );
        expect(seen.at(-1)).toBe("closed");
    });
});

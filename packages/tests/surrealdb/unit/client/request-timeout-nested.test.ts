/**
 * `Surreal.withRequestTimeout` inside another: the shorter of the two limits applies, whichever
 * is inside, so an inner one never lengthens the limit the caller set around it. Under the test
 * clock, against a server that answers a query after three seconds.
 */
import { describe, expect, test } from "bun:test";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import type { RequestTimeoutLimit } from "../../../../sdk/src/RequestTimeout.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import * as TestTransport from "../../../../sdk/src/testing/TestTransport.ts";

const script: TestTransport.Script = {
    query: () => Effect.succeed([{ status: "OK", time: "1ms", result: 1 }]),
};

const layer = Surreal.layer({ requestTimeout: "10 seconds" }).pipe(
    Layer.provideMerge(TestTransport.layer({ script })),
);

/** How one query under `inner` inside `outer` ended, `advance` after it was made. */
const nested = (outer: RequestTimeoutLimit, inner: RequestTimeoutLimit, advance: Duration.Input) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const controls = yield* TestTransport.TestTransport;
                yield* controls.inject(TestTransport.Fault.delay("3 seconds"), {
                    method: "query",
                });
                const fiber = yield* Effect.forkChild(
                    Effect.exit(
                        db
                            .query("RETURN 1")
                            .pipe(
                                Surreal.withRequestTimeout(inner),
                                Surreal.withRequestTimeout(outer),
                            ),
                    ),
                );
                yield* TestClock.adjust(advance);
                return yield* Fiber.join(fiber);
            }),
        ).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
    );

const tagOf = (exit: Exit.Exit<unknown, unknown>): string => {
    if (Exit.isSuccess(exit)) return "ok";
    const found = Exit.findErrorOption(exit);
    return found._tag === "None" ? "no error" : String(Reflect.get(Object(found.value), "_tag"));
};

describe("withRequestTimeout inside another", () => {
    test("a longer inner limit does not lengthen a shorter outer one", async () => {
        expect(tagOf(await nested("200 millis", "5 seconds", "4 seconds"))).toBe(
            "SurrealTimeoutError",
        );
    });

    test('an inner "none" does not lift an outer limit', async () => {
        expect(tagOf(await nested("200 millis", "none", "4 seconds"))).toBe("SurrealTimeoutError");
    });

    test("a shorter inner limit applies inside a longer outer one", async () => {
        expect(tagOf(await nested("5 seconds", "200 millis", "4 seconds"))).toBe(
            "SurrealTimeoutError",
        );
    });

    test("a call within both limits is answered", async () => {
        expect(tagOf(await nested("5 seconds", "4 seconds", "4 seconds"))).toBe("ok");
    });

    test("an outer limit longer than the configured one still applies", async () => {
        expect(tagOf(await nested("20 seconds", "none", "12 seconds"))).toBe("ok");
    });
});

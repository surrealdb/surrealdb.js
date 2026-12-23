/**
 * The facade's `requestTimeout` of one call (ruling 2 of the second review), over the real core
 * and the scripted transport: it is the core's `Surreal.withRequestTimeout`, so it replaces the
 * client's limit for that call alone, and a call that runs out of the limit rejects with the
 * core's `SurrealTimeoutError`. On the live clock, with a server that answers in 300 ms and a
 * client limit of 100 ms.
 */
import { describe, expect, test } from "bun:test";
import * as Core from "@surrealdb/effect";
import { Effect, Layer } from "effect";
import * as TestClock from "effect/testing/TestClock";
import * as Facade from "../../../../sdk/src/promise/index.ts";
import * as TestTransport from "../../../../sdk/src/testing/index.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { scripted } from "../client/scripted.ts";
import { reason } from "./support.ts";

const slow = Core.Surreal.layer({ requestTimeout: "100 millis" }).pipe(
    Layer.provide(
        TestTransport.layer({
            script: {
                query: () =>
                    Effect.delay(
                        Effect.succeed([{ status: "OK", time: "1ms", result: 1 }]),
                        "300 millis",
                    ),
            },
        }),
    ),
);

const tagOf = (error: unknown) => Reflect.get(Object(error), "_tag");

describe("requestTimeout of one call in the Promise facade", () => {
    test("without it, the client's limit rejects the slow call with SurrealTimeoutError", async () => {
        await using db = await Facade.SurrealClient.connect(slow);
        expect(await db.query("RETURN 1").then(() => "answered", tagOf)).toBe(
            "SurrealTimeoutError",
        );
    });

    test("a longer one lets the call answer, and the next call has the client's limit again", async () => {
        await using db = await Facade.SurrealClient.connect(slow);
        expect(await db.query("RETURN 1", undefined, { requestTimeout: "2 seconds" })).toEqual([1]);
        expect(await db.query("RETURN 1").then(() => "answered", tagOf)).toBe(
            "SurrealTimeoutError",
        );
    });

    test('"none" lets the call answer', async () => {
        await using db = await Facade.SurrealClient.connect(slow);
        expect(await db.queryAnswers("RETURN 1", { requestTimeout: "none" })).toHaveLength(1);
    });
});

for (const sent of [false, true]) {
    test(`the facade reports sent=${sent} at the same deadline as the core`, async () => {
        const script = scripted(() => Effect.never);
        const layer = Core.Surreal.layer({
            requestTimeout: "1 second",
            startup: "background",
            ...(sent ? {} : { auth: Core.Auth.provider(Effect.never) }),
        }).pipe(
            Layer.provide(Layer.succeed(SurrealTransport, script.transport)),
            Layer.provideMerge(TestClock.layer()),
        );
        await using db = await Facade.SurrealClient.connect(layer);
        let settled = false;
        const result = reason(db.query("RETURN 1")).finally(() => {
            settled = true;
        });
        await db.runEffect(TestClock.adjust("999 millis"));
        expect(settled).toBe(false);
        await db.runEffect(TestClock.adjust("1 millis"));
        expect(await result).toMatchObject({ _tag: "SurrealTimeoutError", sent });
        expect(script.calls.map((call) => call.method)).toEqual(sent ? ["query"] : []);
    });
}

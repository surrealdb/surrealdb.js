/**
 * One deadline over the wait for a background start and the request (decision 19): the time a
 * call waited for the start is taken off what the transport is given. Under the test clock.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { Auth } from "../../../../sdk/src/Session.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { ok, scripted } from "./scripted.ts";

const root = { username: "root", password: Redacted.make("secret") };

describe("the wait for a background start is taken off the call's deadline", () => {
    test("a call that waited 600 ms of a 1 s limit gives the transport 400 ms", async () => {
        const script = scripted((call) => Effect.succeed(call.method === "signin" ? "t" : [ok(1)]));
        const layer = Surreal.layer({
            auth: Auth.provider(Effect.as(Effect.sleep("600 millis"), root)),
            startup: "background",
            requestTimeout: "1 second",
        }).pipe(Layer.provide(Layer.succeed(SurrealTransport, script.transport)));
        const exit = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const call = yield* Effect.forkScoped(Effect.exit(db.query("RETURN 1")));
                    yield* TestClock.adjust("600 millis");
                    return yield* Fiber.join(call);
                }).pipe(Effect.provide(Layer.provideMerge(layer, TestClock.layer()))),
            ),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        if (!Exit.isSuccess(exit.value)) throw new Error(Cause.pretty(exit.value.cause));
        const query = script.calls.find((call) => call.method === "query");
        expect(query?.timeout).toEqual(Duration.millis(400));
    });

    test("the version a feature check asks, after 600 ms of a 1 s limit, gets 400 ms", async () => {
        const script = scripted((call) =>
            Effect.succeed(call.method === "signin" ? "t" : "surrealdb-2.3.7"),
        );
        const transport = { ...script.transport, supports: () => false };
        const layer = Surreal.layer({
            auth: Auth.provider(Effect.as(Effect.sleep("600 millis"), root)),
            startup: "background",
            requestTimeout: "1 second",
        }).pipe(Layer.provide(Layer.succeed(SurrealTransport, transport)));
        const exit = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const call = yield* Effect.forkScoped(Effect.flip(db.pgsql("SELECT 1")));
                    yield* TestClock.adjust("600 millis");
                    return yield* Fiber.join(call);
                }).pipe(Effect.provide(Layer.provideMerge(layer, TestClock.layer()))),
            ),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(exit.value).toMatchObject({
            _tag: "SurrealUnsupportedFeatureError",
            feature: "sql-dialects",
            version: "surrealdb-2.3.7",
        });
        const version = script.calls.find((call) => call.method === "version");
        expect(version?.timeout).toEqual(Duration.millis(400));
    });
});

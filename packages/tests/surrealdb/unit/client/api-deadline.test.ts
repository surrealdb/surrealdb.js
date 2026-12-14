/**
 * One deadline over an api call (decision 19): the time the call waited for a background start is
 * taken off what the transport is given, on both routes, by `api::invoke` and through the `/api`
 * endpoint. Under the test clock.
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
import { Database, Namespace } from "../../../../sdk/src/Brand.ts";
import { Auth } from "../../../../sdk/src/Session.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import * as TestTransport from "../../../../sdk/src/testing/TestTransport.ts";
import type { EndpointRequest } from "../../../../sdk/src/transport/Transport.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { scripted } from "./scripted.ts";

const root = { username: "root", password: Redacted.make("secret") };

/** A client whose background start signs in for 600 ms, under a limit of one second. */
const config = {
    auth: Auth.provider(Effect.as(Effect.sleep("600 millis"), root)),
    startup: "background",
    requestTimeout: "1 second",
} as const;

describe("the wait for a background start is taken off an api call's deadline", () => {
    test("an api call that waited 600 ms of a 1 s limit gives its query 400 ms", async () => {
        const script = scripted((call) =>
            Effect.succeed(
                call.method === "signin"
                    ? "t"
                    : [{ status: "OK", time: "", result: { status: 200, headers: {} } }],
            ),
        );
        const layer = Surreal.layer(config).pipe(
            Layer.provide(Layer.succeed(SurrealTransport, script.transport)),
        );
        const exit = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const call = yield* Effect.forkScoped(Effect.exit(db.api().get("/x")));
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

    test("an endpoint api call that waited 600 ms of a 1 s limit gives the request 400 ms", async () => {
        const requests: Array<EndpointRequest> = [];
        const layer = Surreal.layer({
            ...config,
            namespace: Namespace("shop"),
            database: Database("main"),
        }).pipe(
            Layer.provideMerge(
                TestTransport.layer({
                    script: { signin: () => Effect.succeed("t") },
                    endpoints: (request) => {
                        requests.push(request);
                        return Effect.succeed({
                            status: 204,
                            contentType: null,
                            body: new Uint8Array(),
                        });
                    },
                }),
            ),
        );
        const exit = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const call = yield* Effect.forkScoped(
                        Effect.exit(db.api({ endpoint: true }).get("/x")),
                    );
                    yield* TestClock.adjust("600 millis");
                    return yield* Fiber.join(call);
                }).pipe(Effect.provide(Layer.provideMerge(layer, TestClock.layer()))),
            ),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        if (!Exit.isSuccess(exit.value)) throw new Error(Cause.pretty(exit.value.cause));
        expect(requests.map((request) => request.timeout)).toEqual([Duration.millis(400)]);
    });
});

describe("an endpoint api call that never answers ends at the configured limit", () => {
    for (const by of ["client", "transport"] as const) {
        test(`with the limit applied by the ${by}, it fails with SurrealTimeoutError`, async () => {
            const transport = TestTransport.layer({
                endpoints: () => Effect.never,
                ...(by === "transport" ? { requestTimeout: "1 second" } : {}),
            });
            const layer = Surreal.layer({
                namespace: Namespace("shop"),
                database: Database("main"),
                ...(by === "client" ? { requestTimeout: "1 second" } : {}),
            }).pipe(Layer.provideMerge(transport));
            const exit = await Effect.runPromiseExit(
                Effect.scoped(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const call = yield* Effect.forkScoped(
                            Effect.flip(db.api({ endpoint: true }).get("/x")),
                        );
                        yield* TestClock.adjust("999 millis");
                        expect(call.pollUnsafe()).toBeUndefined();
                        yield* TestClock.adjust("1 millis");
                        return yield* Fiber.join(call);
                    }).pipe(Effect.provide(Layer.provideMerge(layer, TestClock.layer()))),
                ),
            );
            if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
            expect(exit.value).toMatchObject({ _tag: "SurrealTimeoutError", sent: true });
        });
    }
});

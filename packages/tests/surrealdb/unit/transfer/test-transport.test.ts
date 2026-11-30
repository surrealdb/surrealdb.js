/**
 * The scripted transport's `Capability.Endpoints`, which stands for the server's endpoints in the
 * tests of import and export: it refuses after it closed, makes the check when it sends, applies
 * the deadline, ends a request in flight when it closes, and streams its answer.
 */
import { describe, expect, test } from "bun:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Capability from "../../../../sdk/src/Capability.ts";
import {
    SurrealConnectionUnavailableError,
    SurrealEndpointTerminatedError,
    SurrealHttpError,
    SurrealTimeoutError,
    SurrealUsageError,
} from "../../../../sdk/src/errors.ts";
import * as TestTransport from "../../../../sdk/src/testing/TestTransport.ts";
import type { EndpointRequest } from "../../../../sdk/src/transport/Transport.ts";
import { run, settle } from "../transport/clock.ts";

const request: EndpointRequest = { method: "POST", path: "/import", recheck: () => undefined };

const built = (options: TestTransport.TestTransportOptions, scope: Scope.Scope) =>
    Effect.map(Layer.buildWithScope(TestTransport.layer(options), scope), (context) => ({
        endpoints: Context.get(context, Capability.Endpoints),
        controls: Context.get(context, TestTransport.TestTransport),
    }));

describe("the scripted transport's endpoints", () => {
    test("answer 200 with no body when no script is given", async () => {
        const answer = await run(
            Effect.flatMap(Effect.scope, (scope) =>
                Effect.flatMap(built({}, scope), ({ endpoints }) => endpoints.request(request)),
            ),
        );
        expect(answer.status).toBe(200);
        expect(answer.body.byteLength).toBe(0);
    });

    test("a check that refuses fails the request, and the script is not asked", async () => {
        let asked = 0;
        const exit = await run(
            Effect.flatMap(Effect.scope, (scope) =>
                Effect.flatMap(
                    built(
                        {
                            endpoints: () =>
                                Effect.sync(() => {
                                    asked += 1;
                                    return {
                                        status: 200,
                                        contentType: null,
                                        body: new Uint8Array(),
                                    };
                                }),
                        },
                        scope,
                    ),
                    ({ endpoints }) =>
                        Effect.exit(
                            endpoints.request({
                                ...request,
                                recheck: () => new SurrealUsageError({ reason: "session-closed" }),
                            }),
                        ),
                ),
            ),
        );
        expect(exit).toEqual(Exit.fail(new SurrealUsageError({ reason: "session-closed" })));
        expect(asked).toBe(0);
    });

    test("a request in flight is ended when it closes, and one after is refused", async () => {
        const outcome = await run(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const { endpoints } = yield* built({ endpoints: () => Effect.never }, scope);
                const fiber = yield* Effect.forkScoped(Effect.exit(endpoints.request(request)));
                yield* settle;
                yield* Scope.close(scope, Exit.void);
                const during = yield* Fiber.join(fiber);
                const after = yield* Effect.exit(endpoints.request(request));
                return { during, after };
            }),
        );
        expect(outcome.during).toEqual(
            Exit.fail(new SurrealEndpointTerminatedError({ path: "/import", reason: "closed" })),
        );
        expect(outcome.after).toEqual(
            Exit.fail(new SurrealConnectionUnavailableError({ reason: "closed" })),
        );
    });

    test("its deadline fails the request, sent", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const { endpoints } = yield* built(
                    { endpoints: () => Effect.never },
                    yield* Effect.scope,
                );
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(endpoints.request({ ...request, timeout: "1 second" })),
                );
                yield* settle;
                yield* TestClock.adjust("1 second");
                return yield* Fiber.join(fiber);
            }),
        );
        expect(exit).toEqual(Exit.fail(new SurrealTimeoutError({ sent: true })));
    });

    test("its stream gives the body, or fails on a status other than 200", async () => {
        const bytes = new Uint8Array([1, 2]);
        const outcome = await run(
            Effect.gen(function* () {
                const scope = yield* Effect.scope;
                const ok = yield* built(
                    {
                        endpoints: () =>
                            Effect.succeed({ status: 200, contentType: null, body: bytes }),
                    },
                    scope,
                );
                const refused = yield* built(
                    {
                        endpoints: () =>
                            Effect.succeed({
                                status: 403,
                                contentType: null,
                                body: new TextEncoder().encode("denied"),
                            }),
                    },
                    scope,
                );
                return {
                    chunks: yield* Stream.runCollect(ok.endpoints.stream(request)),
                    failed: yield* Effect.exit(
                        Stream.runCollect(refused.endpoints.stream(request)),
                    ),
                };
            }),
        );
        expect(outcome.chunks).toEqual([bytes]);
        const found = Exit.isFailure(outcome.failed)
            ? Exit.findErrorOption(outcome.failed)
            : undefined;
        expect(found?._tag === "Some" ? found.value : undefined).toBeInstanceOf(SurrealHttpError);
    });
});

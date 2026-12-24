/**
 * `ConnectOptions.reconnect`, as `SurrealConfig.reconnect` of `Surreal.layerWebSocket`: the
 * schedule the caller gives is the transport's. With `Schedule.recurs(0)` and a server that
 * refuses every socket, building the client fails at once after one attempt; with the default
 * schedule it would still be dialling.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { run, settle } from "../transport/clock.ts";
import { fakeServer } from "../transport/fake-server.ts";

describe("SurrealConfig.reconnect of layerWebSocket", () => {
    test("is the transport's schedule: recurs(0) fails the build after one attempt", async () => {
        const server = fakeServer({ sockets: () => "refuse" });
        const ended = await run(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(
                        Layer.build(
                            Surreal.layerWebSocket("ws://127.0.0.1:8000/rpc", {
                                reconnect: Schedule.recurs(0),
                                transport: { dial: server.dial },
                            }),
                        ),
                    ),
                );
                yield* settle;
                const done = fiber.pollUnsafe();
                yield* Fiber.interrupt(fiber);
                return done;
            }),
        );
        expect(ended !== undefined && Exit.isSuccess(ended) && Exit.isFailure(ended.value)).toBe(
            true,
        );
        const failure =
            ended !== undefined && Exit.isSuccess(ended)
                ? Exit.findErrorOption(ended.value)
                : undefined;
        expect(failure?._tag === "Some" ? failure.value : undefined).toMatchObject({
            _tag: "SurrealConnectError",
            attempts: 1,
        });
        expect(server.sockets).toHaveLength(2);
    });
});

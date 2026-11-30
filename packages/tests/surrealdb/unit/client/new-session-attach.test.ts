/**
 * `newSession` interrupted while its `attach` is in flight (review finding B-R12.1). The caller
 * stops waiting after the `attach` was written; when the server answers it after all, the
 * session it attached is detached, once, on that session, and the client is still usable.
 */
import { describe, expect, test } from "bun:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { WebSocketTransport } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "../transport/clock.ts";
import { answer, fakeServer } from "../transport/fake-server.ts";

describe("newSession interrupted while its attach is in flight", () => {
    test("the session the late answer attached is detached once, and the client is still usable", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const outcome = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    Layer.provideMerge(
                        Surreal.layer({}),
                        WebSocketTransport.layer("ws://127.0.0.1:8000/rpc", {
                            dial: server.dial,
                            reconnect: Schedule.spaced("1 hour"),
                        }),
                    ),
                );
                const client = Context.get(context, Surreal);
                const opening = yield* Effect.forkScoped(
                    Effect.scoped(Effect.provide(client.newSession(), context)),
                );
                yield* settle;
                const attached = server.pending("attach");
                yield* Fiber.interrupt(opening);
                const exit = yield* Fiber.await(opening);
                answer(server, "attach", null);
                yield* settle;
                const detaches = server.received.filter((each) => each.method === "detach");
                for (const each of server.pending("detach")) server.result(each, null);
                yield* settle;
                const after = yield* Effect.forkScoped(client.query("RETURN 1"));
                yield* settle;
                answer(server, "query", [{ status: "OK", result: 1, time: "" }]);
                return {
                    attached,
                    exit,
                    detaches,
                    after: yield* Effect.exit(Fiber.join(after)),
                };
            }),
        );
        expect(outcome.attached).toHaveLength(1);
        expect(Exit.hasInterrupts(outcome.exit)).toBe(true);
        expect(outcome.detaches).toHaveLength(1);
        expect(String(outcome.detaches[0]?.session)).toBe(String(outcome.attached[0]?.session));
        expect(server.received.filter((each) => each.method === "attach")).toHaveLength(1);
        expect(Exit.isSuccess(outcome.after)).toBe(true);
    });
});

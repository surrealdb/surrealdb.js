/**
 * `ReconnectOptions.catch`, as the input of the reconnect `Schedule`: the supervisor gives the
 * schedule the failure of the attempt it decides after (`transport/WebSocket.ts`, `next(last)`),
 * so a schedule can decide by it, as 2.2.2's `catch` could. The type of that input is pinned in
 * `typecheck/transport/websocket.ts`; this is the value the schedule is given at run time.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type { ReadyFailure } from "../../../../sdk/src/transport/Transport.ts";
import * as WebSocketTransport from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "../transport/clock.ts";
import { fakeServer } from "../transport/fake-server.ts";

describe("the reconnect schedule's input", () => {
    test("is the failure of each attempt, and a schedule that refuses it stops the dialling", async () => {
        const server = fakeServer({ sockets: () => "refuse" });
        const seen: Array<ReadyFailure | undefined> = [];
        const reconnect = Schedule.recurs(10).pipe(
            Schedule.while(({ input }: Schedule.Metadata<number, ReadyFailure | undefined>) => {
                seen.push(input);
                return seen.length < 3;
            }),
        );
        await run(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(
                        Layer.build(
                            WebSocketTransport.layer("ws://127.0.0.1:8000/rpc", {
                                reconnect,
                                dial: server.dial,
                            }),
                        ),
                    ),
                );
                yield* settle;
                yield* Fiber.interrupt(fiber);
            }),
        );
        expect(seen).toHaveLength(3);
        for (const input of seen) {
            expect(input).toMatchObject({ _tag: "SurrealConnectError" });
        }
        // Three attempts, each offering `cbor.2, cbor` then `cbor`: the third decision stopped it.
        expect(server.sockets).toHaveLength(6);
    });
});

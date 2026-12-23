/**
 * Ruling 12 on N18: a call's deadline is on the transport contract, so the transport, which owns
 * the write, decides `sent`. A call that never reached a socket times out `sent: false`; one that
 * may have reached the server, `sent: true`. The call's deadline replaces the layer's.
 */
import { describe, expect, test } from "bun:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { WebSocketTransport } from "../../../../sdk/src/transport/WebSocket.ts";
import { fakeServer } from "./fake-server.ts";

/** The `sent` of a timeout, or what the call ended with instead. */
const sentOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
    const found = Exit.findErrorOption(exit);
    if (found._tag === "None") return "no error";
    const error = found.value;
    return typeof error === "object" &&
        error !== null &&
        Reflect.get(error, "_tag") === "SurrealTimeoutError"
        ? Reflect.get(error, "sent")
        : Reflect.get(Object(error), "_tag");
};

const bounded = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.timeoutOrElse(effect, {
        duration: "5 seconds",
        orElse: () => Effect.succeed("hung" as const),
    });

describe("ruling 12: the transport applies a call's deadline", () => {
    test("websocket: a call that never reached a socket times out sent: false", async () => {
        // No socket ever opens: the call waits for one, unwritten.
        const server = fakeServer({ sockets: () => "manual" });
        const exit = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const transport = Context.get(
                        yield* Layer.build(
                            WebSocketTransport.layer("ws://127.0.0.1:8000/rpc", {
                                dial: server.dial,
                                reconnect: Schedule.spaced("1 hour"),
                            }),
                        ),
                        SurrealTransport,
                    );
                    return yield* Effect.exit(
                        bounded(
                            transport.request({
                                method: "query",
                                params: ["RETURN 1"],
                                timeout: "50 millis",
                            }),
                        ),
                    );
                }),
            ),
        );
        expect(sentOf(exit)).toBe(false);
    });

    test("http: a call whose fetch never answers times out sent: true, at its own deadline", async () => {
        const fetch: Fetch = (_input, init) =>
            new Promise((_resolve, reject) => {
                init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            });
        const exit = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const transport = Context.get(
                        yield* Layer.build(
                            HttpTransport.layer("http://127.0.0.1:8000/rpc", {
                                fetch,
                                requestTimeout: "1 hour",
                                checkVersion: false,
                            }),
                        ),
                        SurrealTransport,
                    );
                    return yield* Effect.exit(
                        bounded(
                            transport.request({
                                method: "query",
                                params: ["RETURN 1"],
                                timeout: "50 millis",
                            }),
                        ),
                    );
                }),
            ),
        );
        expect(sentOf(exit)).toBe(true);
    });
});

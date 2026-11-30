/**
 * Ruling 12, the client's half: `Surreal.layer` passes a call's deadline to the transport as the
 * call's `timeout`, and does not time the call out itself. The transport owns the write, so a call
 * that never reached a socket times out `sent: false`.
 */
import { describe, expect, test } from "bun:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { WebSocketTransport } from "../../../../sdk/src/transport/WebSocket.ts";
import { fakeServer } from "../transport/fake-server.ts";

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

describe("ruling 12: Surreal.layer hands a call's deadline to the transport", () => {
    test("over a socket that never opens, a query times out sent: false", async () => {
        const server = fakeServer({ sockets: () => "manual" });
        const transport = WebSocketTransport.layer("ws://127.0.0.1:8000/rpc", {
            dial: server.dial,
            reconnect: Schedule.spaced("1 hour"),
        });
        const exit = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const client = Context.get(
                        yield* Layer.build(
                            Layer.provide(
                                Surreal.layer({
                                    requestTimeout: "50 millis",
                                    startup: "background",
                                }),
                                transport,
                            ),
                        ),
                        Surreal,
                    );
                    return yield* Effect.exit(
                        Effect.timeoutOrElse(client.query("RETURN 1"), {
                            duration: "5 seconds",
                            orElse: () => Effect.succeed("hung" as const),
                        }),
                    );
                }),
            ),
        );
        expect(sentOf(exit)).toBe(false);
    });
});

/**
 * `Surreal#close` and `Surreal#closeSession` (which in 2.2.2 closes the connection): closing the
 * scope the layer was built in. The client over a WebSocket transport is connected while the
 * scope is open; once it closes, the status is `closed` and the socket is closed.
 */
import { describe, expect, test } from "bun:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { WebSocketTransport } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "../transport/clock.ts";
import { fakeServer } from "../transport/fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";

describe("closing the client", () => {
    test("is closing the scope its layer was built in: the status is closed, and so is the socket", async () => {
        const server = fakeServer();
        const seen = await run(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const context = yield* Layer.buildWithScope(
                    Surreal.layer().pipe(
                        Layer.provide(
                            WebSocketTransport.layer(url, {
                                dial: server.dial,
                                reconnect: Schedule.recurs(0),
                            }),
                        ),
                    ),
                    scope,
                );
                const db = Context.get(context, Surreal);
                const open = yield* db.status.current;
                const socketOpen = server.sockets[0]?.closes ?? 0;
                yield* Scope.close(scope, Exit.void);
                yield* settle;
                const closed = yield* db.status.current;
                return { open, socketOpen, closed, socketClosed: server.sockets[0]?.closes ?? 0 };
            }),
        );
        expect(seen.open).toBe("connected");
        expect(seen.socketOpen).toBe(0);
        expect(seen.closed).toBe("closed");
        expect(seen.socketClosed).toBeGreaterThan(0);
    });
});

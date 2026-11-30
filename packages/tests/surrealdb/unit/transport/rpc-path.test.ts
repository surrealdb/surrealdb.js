/**
 * Ruling 10 on N05: an address whose path does not end `/rpc` names its `/rpc` endpoint, as
 * 2.2.2's `parseEndpoint` makes it (`sdk/src/internal/http.ts:445-456`). Both transports dial,
 * and ask `/health` beside, the same endpoint for `host`, `host/` and `host/rpc`; a mount path is
 * kept.
 */
import { describe, expect, test } from "bun:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { endpointOf, webSocketRpcOf } from "../../../../sdk/src/internal/http.ts";
import type { Dial } from "../../../../sdk/src/internal/socket.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { WebSocketTransport } from "../../../../sdk/src/transport/WebSocket.ts";
import type { HttpUrl, WebSocketUrl } from "../../../../sdk/src/Url.ts";
import { run } from "./clock.ts";
import { fakeServer } from "./fake-server.ts";

describe("ruling 10: an address without /rpc", () => {
    const http: ReadonlyArray<readonly [HttpUrl, string]> = [
        ["http://127.0.0.1:8000", "http://127.0.0.1:8000/rpc"],
        ["http://127.0.0.1:8000/", "http://127.0.0.1:8000/rpc"],
        ["http://127.0.0.1:8000/rpc", "http://127.0.0.1:8000/rpc"],
        ["https://db.example/surreal", "https://db.example/surreal/rpc"],
    ];
    for (const [given, expected] of http) {
        test(`${given} names ${expected}, and its /health beside it`, () => {
            expect(endpointOf(given, { kind: "rpc" }).href).toBe(expected);
            expect(endpointOf(given, { kind: "health" }).href).toBe(
                `${expected.slice(0, -4)}/health`,
            );
        });
    }

    const ws: ReadonlyArray<readonly [WebSocketUrl, WebSocketUrl]> = [
        ["ws://127.0.0.1:8000", "ws://127.0.0.1:8000/rpc"],
        ["ws://127.0.0.1:8000/", "ws://127.0.0.1:8000/rpc"],
        ["wss://db.example/surreal/rpc", "wss://db.example/surreal/rpc"],
        ["wss://db.example/surreal", "wss://db.example/surreal/rpc"],
    ];
    for (const [given, expected] of ws) {
        test(`${given} is dialled as ${expected}`, async () => {
            expect(webSocketRpcOf(given)).toBe(expected);
            const server = fakeServer();
            const dialled: Array<WebSocketUrl> = [];
            const dial: Dial = (url, offer) => {
                dialled.push(url);
                return server.dial(url, offer);
            };
            await run(
                Effect.gen(function* () {
                    const transport = Context.get(
                        yield* Layer.build(
                            WebSocketTransport.layer(given, {
                                dial,
                                reconnect: Schedule.recurs(0),
                            }),
                        ),
                        SurrealTransport,
                    );
                    yield* transport.ready ?? Effect.void;
                }),
            );
            expect(dialled).toEqual([expected]);
        });
    }

    test("the HTTP transport posts to /rpc for an address without it", async () => {
        const asked: Array<string> = [];
        const fetch: Fetch = (input) => {
            asked.push(input.href);
            return Promise.resolve(new Response("", { status: 500 }));
        };
        await run(
            Effect.gen(function* () {
                const transport = Context.get(
                    yield* Layer.build(HttpTransport.layer("http://127.0.0.1:8000", { fetch })),
                    SurrealTransport,
                );
                yield* Effect.exit(transport.ready ?? Effect.void);
            }),
        );
        expect(asked).toEqual(["http://127.0.0.1:8000/rpc"]);
    });
});

/**
 * A call's check, made again in the turn it is about to be written (decision 33).
 *
 * The types prove that only a call that carries a check can fail with its error, and that the
 * check is plain synchronous code (`typecheck/transport/websocket.ts`). What a type cannot prove
 * is when the check runs: a call that waited for a connection is checked as it leaves, not as it
 * was made, and one whose check fails then is never handed to the socket.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { SurrealUsageError } from "../../../../sdk/src/errors.ts";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { open, WebSocketTransport } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "./clock.ts";
import { answer, fakeServer } from "./fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";
const everySecond = Schedule.spaced("1 second");
const ended = new SurrealUsageError({ reason: "transaction-ended" });

const errorOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" ? found.value : undefined;
};

describe("a call's check is made again as it is written", () => {
    test("a call that waited, and whose check fails as it leaves, is never sent", async () => {
        // The server does not answer `version` until told, so the call waits for the handshake.
        const server = fakeServer({ version: undefined });
        let over = false;
        let asked = 0;
        const exit = await run(
            Effect.gen(function* () {
                const connection = yield* open(url, { dial: server.dial, reconnect: everySecond });
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(
                        connection.request(
                            { method: "query", params: ["RETURN 1"] },
                            {
                                recheck: () => {
                                    asked += 1;
                                    return over ? ended : undefined;
                                },
                            },
                        ),
                    ),
                );
                yield* settle;
                // Admitted while it was valid; it ends before the socket is ready.
                over = true;
                answer(server, "version", "surrealdb-2.2.2");
                yield* settle;
                return yield* Fiber.join(fiber);
            }),
        );
        expect(errorOf(exit)).toBe(ended);
        expect(asked).toBe(1);
        expect(server.received.filter((request) => request.method === "query")).toHaveLength(0);
    });

    test("a call whose check passes as it leaves is sent once, and answered", async () => {
        const server = fakeServer({ version: undefined });
        let asked = 0;
        const value = await run(
            Effect.gen(function* () {
                const connection = yield* open(url, { dial: server.dial, reconnect: everySecond });
                const fiber = yield* Effect.forkScoped(
                    connection.request(
                        { method: "query", params: ["RETURN 1"] },
                        {
                            recheck: () => {
                                asked += 1;
                                return undefined;
                            },
                        },
                    ),
                );
                yield* settle;
                expect(asked).toBe(0);
                answer(server, "version", "surrealdb-2.2.2");
                yield* settle;
                answer(server, "query", [1]);
                return yield* Fiber.join(fiber);
            }),
        );
        expect(value).toEqual([1]);
        expect(asked).toBe(1);
        expect(server.received.filter((request) => request.method === "query")).toHaveLength(1);
    });

    test("the layer's transport carries a call's check through to the socket", async () => {
        const server = fakeServer({ version: undefined });
        let over = false;
        const exit = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    WebSocketTransport.layer(url, { dial: server.dial, reconnect: everySecond }),
                );
                const transport = Context.get(context, SurrealTransport);
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(
                        transport.request({
                            method: "query",
                            params: ["RETURN 1"],
                            recheck: () => (over ? ended : undefined),
                        }),
                    ),
                );
                yield* settle;
                over = true;
                answer(server, "version", "surrealdb-2.2.2");
                yield* settle;
                return yield* Fiber.join(fiber);
            }),
        );
        expect(errorOf(exit)).toBe(ended);
        expect(server.received.filter((request) => request.method === "query")).toHaveLength(0);
    });

    test("a streamed query that waited, and whose check fails as it leaves, is never sent", async () => {
        const server = fakeServer({ version: undefined });
        let over = false;
        let asked = 0;
        const exit = await run(
            Effect.gen(function* () {
                const connection = yield* open(url, { dial: server.dial, reconnect: everySecond });
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(
                        Stream.runDrain(
                            connection.stream(
                                { method: "query", params: ["CREATE t"] },
                                {
                                    recheck: () => {
                                        asked += 1;
                                        return over ? ended : undefined;
                                    },
                                },
                            ),
                        ),
                    ),
                );
                yield* settle;
                over = true;
                answer(server, "version", "surrealdb-3.3.4");
                yield* settle;
                return yield* Fiber.join(fiber);
            }),
        );
        expect(errorOf(exit)).toBe(ended);
        expect(asked).toBe(1);
        expect(
            server.received.filter((request) => request.method.startsWith("query")),
        ).toHaveLength(0);
    });

    test("the layer's streaming capability carries a stream's check through to the socket", async () => {
        const server = fakeServer({ version: undefined });
        let over = false;
        const exit = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    WebSocketTransport.layer(url, { dial: server.dial, reconnect: everySecond }),
                );
                const streaming = Context.get(context, Capability.Streaming);
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(
                        Stream.runDrain(
                            streaming.stream({
                                method: "query",
                                params: ["CREATE t"],
                                recheck: () => (over ? ended : undefined),
                            }),
                        ),
                    ),
                );
                yield* settle;
                over = true;
                answer(server, "version", "surrealdb-3.3.4");
                yield* settle;
                return yield* Fiber.join(fiber);
            }),
        );
        expect(errorOf(exit)).toBe(ended);
        expect(
            server.received.filter((request) => request.method.startsWith("query")),
        ).toHaveLength(0);
    });

    test("the layer's `begin` carries its check through to the socket", async () => {
        const server = fakeServer({ version: undefined });
        let over = false;
        const exit = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    WebSocketTransport.layer(url, { dial: server.dial, reconnect: everySecond }),
                );
                const transactions = Context.get(context, Capability.Transactions);
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(
                        transactions.begin(undefined, {
                            recheck: () => (over ? ended : undefined),
                        }),
                    ),
                );
                yield* settle;
                over = true;
                answer(server, "version", "surrealdb-3.3.4");
                yield* settle;
                return yield* Fiber.join(fiber);
            }),
        );
        expect(errorOf(exit)).toBe(ended);
        expect(server.received.filter((request) => request.method === "begin")).toHaveLength(0);
    });

    test("over HTTP the check is made as the request is sent, and a failed one sends nothing", async () => {
        const codec = new CborCodec({});
        const methods: Array<string> = [];
        const fetch: Fetch = async (_input, init) => {
            const body = init.body;
            const decoded =
                body instanceof ArrayBuffer
                    ? codec.decode<{ readonly method: string }>(new Uint8Array(body))
                    : { method: "unknown" };
            methods.push(decoded.method);
            const result = decoded.method === "version" ? "surrealdb-2.2.2" : [1];
            return new Response(exactBuffer(codec.encode({ id: 1, result })), {
                status: 200,
                headers: { "Content-Type": CBOR_MEDIA_TYPE },
            });
        };
        const exit = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    HttpTransport.layer("http://127.0.0.1:8000", { fetch }),
                );
                const transport = Context.get(context, SurrealTransport);
                return yield* Effect.exit(
                    transport.request({
                        method: "query",
                        params: ["RETURN 1"],
                        recheck: () => ended,
                    }),
                );
            }),
        );
        expect(errorOf(exit)).toBe(ended);
        expect(methods.filter((method) => method === "query")).toHaveLength(0);
    });
});

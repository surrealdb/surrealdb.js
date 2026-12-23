/**
 * `DriverOptions` of 2.2.2 as `WebSocketConfig.transport` of `Surreal.layerWebSocket`: each of the
 * transport's own options given there reaches the transport. Each case is one the transport's
 * default would answer differently, so an option the layer dropped fails it.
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
import * as TestClock from "effect/testing/TestClock";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import type { Fetch } from "../../../../sdk/src/transport/Http.ts";
import { run, settle } from "../transport/clock.ts";
import { fakeServer } from "../transport/fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";
const httpUrl = "http://127.0.0.1:8000/rpc";
const once = Schedule.recurs(0);
const tooOld = "surrealdb-1.5.0";
const codec = new CborCodec({});

const tagOf = (exit: Exit.Exit<unknown, { readonly _tag: string }>): string | undefined => {
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" ? found.value._tag : "success";
};

/**
 * A `fetch` for the HTTP transport whose server reports `version`, answers `query` only when
 * `answers` is set, and every other call with `null`.
 */
const httpServer = (version: string, answers: boolean): Fetch => {
    return (_input, init) => {
        const raw = init.body;
        const body =
            raw instanceof ArrayBuffer
                ? codec.decode<{ readonly id: unknown; readonly method: string }>(
                      new Uint8Array(raw),
                  )
                : { id: 0, method: "unknown" };
        if (body.method === "query" && !answers) return new Promise<Response>(() => {});
        const result = body.method === "version" ? version : body.method === "query" ? [] : null;
        return Promise.resolve(
            new Response(Uint8Array.from(codec.encode({ id: body.id, result })), {
                status: 200,
                headers: { "content-type": "application/cbor" },
            }),
        );
    };
};

/** A `fetch` that records the path of each request and answers `200` with no body. */
const recording = () => {
    const paths: Array<string> = [];
    const fetch: Fetch = (input) => {
        paths.push(new URL(String(input)).pathname);
        return Promise.resolve(new Response(null, { status: 200 }));
    };
    return { fetch, paths };
};

describe("WebSocketConfig.transport of layerWebSocket", () => {
    test("heartbeat: a ping is sent at the interval given, not 2.2.2's 30 seconds", async () => {
        const server = fakeServer();
        await run(
            Effect.gen(function* () {
                yield* Layer.build(
                    Surreal.layerWebSocket(url, {
                        reconnect: once,
                        transport: {
                            dial: server.dial,
                            heartbeat: { interval: "5 seconds", timeout: "1 second" },
                        },
                    }),
                );
                yield* TestClock.adjust("5 seconds");
                yield* settle;
            }),
        );
        expect(server.received.filter((request) => request.method === "ping")).toHaveLength(1);
    });

    test("handshakeTimeout: a handshake the server never answers fails the build in time", async () => {
        const server = fakeServer({ version: undefined });
        const ended = await run(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(
                        Layer.build(
                            Surreal.layerWebSocket(url, {
                                reconnect: once,
                                transport: { dial: server.dial, handshakeTimeout: "1 second" },
                            }),
                        ),
                    ),
                );
                yield* settle;
                yield* TestClock.adjust("2 seconds");
                yield* settle;
                const done = fiber.pollUnsafe();
                yield* Fiber.interrupt(fiber);
                return done;
            }),
        );
        // With no limit, 2.2.2's default, the build would still be waiting.
        expect(ended !== undefined && Exit.isSuccess(ended) && Exit.isFailure(ended.value)).toBe(
            true,
        );
    });

    test("health: the health check asks through the fetch given", async () => {
        const server = fakeServer();
        const { fetch, paths } = recording();
        const exit = await run(
            Effect.exit(
                Effect.provide(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        yield* db.health;
                    }),
                    Surreal.layerWebSocket(url, {
                        reconnect: once,
                        transport: { dial: server.dial, health: { fetch } },
                    }),
                ),
            ),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(paths).toEqual(["/health"]);
    });

    test("endpoints: an import asks /import through the fetch given", async () => {
        const server = fakeServer();
        const { fetch, paths } = recording();
        await run(
            Effect.exit(
                Effect.provide(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        yield* db.import("OPTION IMPORT; RETURN 1;");
                    }),
                    Surreal.layerWebSocket(url, {
                        reconnect: once,
                        transport: { dial: server.dial, endpoints: { fetch } },
                    }),
                ),
            ),
        );
        expect(paths).toEqual(["/import"]);
    });

    test("codecs: the socket offers only the codecs given, not cbor.2 beside them", async () => {
        const server = fakeServer();
        await run(
            Layer.build(
                Surreal.layerWebSocket(url, {
                    reconnect: once,
                    transport: { dial: server.dial, codecs: { cbor: codec } },
                }),
            ),
        );
        expect(server.sockets.map((socket) => socket.offer)).toEqual([["cbor"]]);
    });

    test("checkVersion: false connects to a server outside the supported versions", async () => {
        const refused = fakeServer({ version: tooOld });
        const accepted = fakeServer({ version: tooOld });
        const build = (dial: typeof refused.dial, checkVersion?: boolean) =>
            run(
                Effect.exit(
                    Layer.build(
                        Surreal.layerWebSocket(url, {
                            reconnect: once,
                            transport:
                                checkVersion === undefined ? { dial } : { dial, checkVersion },
                        }),
                    ),
                ),
            );
        expect(tagOf(await build(refused.dial))).toBe("SurrealUnsupportedVersionError");
        expect(tagOf(await build(accepted.dial, false))).toBe("success");
    });

    test("requestTimeout: a call the server never answers fails once it has run out", async () => {
        const server = fakeServer();
        const exit = await run(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const fiber = yield* Effect.forkScoped(Effect.exit(db.query("RETURN 1")));
                    yield* settle;
                    yield* TestClock.adjust("2 seconds");
                    yield* settle;
                    const done = fiber.pollUnsafe();
                    yield* Fiber.interrupt(fiber);
                    return done;
                }),
                Surreal.layerWebSocket(url, {
                    reconnect: once,
                    requestTimeout: "1 second",
                    transport: { dial: server.dial },
                }),
            ),
        );
        expect(exit !== undefined && Exit.isSuccess(exit) ? tagOf(exit.value) : "pending").toBe(
            "SurrealTimeoutError",
        );
    });
});

describe("WebSocketConfig.transport.streamBuffer", () => {
    test("streamBuffer: a reader that falls behind the buffer given loses the stream", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const seen: Array<unknown> = [];
        const exit = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    Surreal.layerWebSocket(url, {
                        reconnect: once,
                        transport: { dial: server.dial, streamBuffer: 2 },
                    }),
                );
                const streaming = Context.get(context, Capability.Streaming);
                const reader = yield* Effect.forkScoped(
                    Effect.exit(
                        Stream.runForEach(
                            streaming.stream({ method: "query", params: ["x"] }),
                            (chunk) => Effect.sync(() => seen.push(chunk)),
                        ),
                    ),
                );
                yield* settle;
                const [request] = server.pending("query_stream");
                if (request === undefined) return undefined;
                // Five frames in one turn: the reader cannot pull between them.
                server.frame(request, { stream: "begin" });
                for (let n = 0; n < 5; n++) {
                    server.frame(request, { stream: "rows", index: 0, values: [n] });
                }
                return yield* Fiber.join(reader);
            }),
        );
        // With the default buffer of 1,024 every chunk would be read and the stream would wait.
        expect(seen).toHaveLength(2);
        expect(exit !== undefined && Exit.isFailure(exit)).toBe(true);
    });
});

describe("SurrealConfig of layerWebSocket", () => {
    test("variables: each is set on the connection's own session as it starts", async () => {
        const server = fakeServer();
        const fiber = run(
            Effect.gen(function* () {
                const built = yield* Effect.forkScoped(
                    Layer.build(
                        Surreal.layerWebSocket(url, {
                            reconnect: once,
                            variables: { who: "ada" },
                            transport: { dial: server.dial },
                        }),
                    ),
                );
                yield* settle;
                for (const call of server.pending("let")) server.result(call, null);
                yield* settle;
                yield* Fiber.interrupt(built);
            }),
        );
        await fiber;
        expect(
            server.received.filter((call) => call.method === "let").map((call) => call.params),
        ).toEqual([["who", "ada"]]);
    });
});

describe("the address of layerWebSocket", () => {
    test("one without /rpc dials it with /rpc appended, as 2.2.2 did", async () => {
        const server = fakeServer();
        await run(
            Layer.build(
                Surreal.layerWebSocket("ws://127.0.0.1:8000/base", {
                    reconnect: once,
                    transport: { dial: server.dial },
                }),
            ),
        );
        expect(server.sockets.map((socket) => new URL(socket.url).pathname)).toEqual(["/base/rpc"]);
    });
});

describe("HttpConfig of layerHttp", () => {
    test("transport.checkVersion: false connects to a server outside the supported versions", async () => {
        const build = (checkVersion?: boolean) =>
            Effect.runPromise(
                Effect.exit(
                    Effect.scoped(
                        Layer.build(
                            Surreal.layerHttp(httpUrl, {
                                transport:
                                    checkVersion === undefined
                                        ? { fetch: httpServer(tooOld, true) }
                                        : { fetch: httpServer(tooOld, true), checkVersion },
                            }),
                        ),
                    ),
                ),
            );
        expect(tagOf(await build())).toBe("SurrealUnsupportedVersionError");
        expect(tagOf(await build(false))).toBe("success");
    });

    test("requestTimeout: a call the server never answers fails once it has run out", async () => {
        const exit = await run(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const fiber = yield* Effect.forkScoped(Effect.exit(db.query("RETURN 1")));
                    yield* settle;
                    yield* TestClock.adjust("2 seconds");
                    yield* settle;
                    const done = fiber.pollUnsafe();
                    yield* Fiber.interrupt(fiber);
                    return done;
                }),
                Surreal.layerHttp(httpUrl, {
                    requestTimeout: "1 second",
                    transport: { fetch: httpServer("surrealdb-3.3.4", false) },
                }),
            ),
        );
        expect(exit !== undefined && Exit.isSuccess(exit) ? tagOf(exit.value) : "pending").toBe(
            "SurrealTimeoutError",
        );
    });
});

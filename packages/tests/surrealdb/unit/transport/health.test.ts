/**
 * Ported from `packages/tests/surrealdb/unit/health.test.ts` of 2.2.2: the health check.
 *
 * 2.2.2's `health()` asks the server's `/health` endpoint, with no credential, over HTTP and over
 * WebSocket (`engine/http.ts:128`, `engine/websocket.ts:283`), and an embedded engine with `ping`.
 * In 3.0 each transport that can reach the endpoint offers `health` on its contract (F26): over
 * WebSocket it is asked beside the socket's address, `http` for `ws` and `https` for `wss`. A
 * `ping` sent as a call is still a call: over HTTP the endpoint answers it, over WebSocket the RPC.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { WebSocketTransport } from "../../../../sdk/src/transport/WebSocket.ts";
import type { HttpUrl, WebSocketUrl } from "../../../../sdk/src/Url.ts";
import { run, settle } from "./clock.ts";
import { fakeServer } from "./fake-server.ts";

interface Seen {
    readonly method: string;
    readonly path: string;
    readonly rpc: string | undefined;
    readonly authorization: string | null;
}

/** A server whose `/health` answers `status`, and whose RPC answers a sign-in with a token. */
const serving = (status: number) => {
    const codec = new CborCodec({});
    const seen: Array<Seen> = [];
    const fetch: Fetch = (input, init) => {
        const raw = init.body;
        const body =
            raw instanceof ArrayBuffer
                ? codec.decode<{ readonly id: unknown; readonly method: string }>(
                      new Uint8Array(raw),
                  )
                : undefined;
        seen.push({
            method: init.method ?? "GET",
            path: input.pathname,
            rpc: body?.method,
            authorization: new Headers(init.headers).get("Authorization"),
        });
        if (body === undefined) return Promise.resolve(new Response(null, { status }));
        const result = body.method === "version" ? "surrealdb-2.2.2" : "a-token";
        return Promise.resolve(
            new Response(exactBuffer(codec.encode({ id: body.id, result })), {
                status: 200,
                headers: { "Content-Type": CBOR_MEDIA_TYPE },
            }),
        );
    };
    return { fetch, seen };
};

/** Signs in over HTTP, then asks for the server's health. */
const healthOverHttp = (address: HttpUrl, fetch: Fetch) =>
    run(
        Effect.gen(function* () {
            const transport = Context.get(
                yield* Layer.build(HttpTransport.layer(address, { fetch })),
                SurrealTransport,
            );
            yield* transport.ready ?? Effect.void;
            yield* transport.request({
                method: "signin",
                params: [{ user: "root", pass: "root" }],
            });
            yield* transport.request({ method: "query", params: ["RETURN 1"] });
            return yield* Effect.exit(transport.request({ method: "ping", params: [] }));
        }),
    );

describe("the health check", () => {
    test("over HTTP it asks the /health endpoint, with GET and without a credential", async () => {
        const { fetch, seen } = serving(200);
        const exit = await healthOverHttp("http://localhost:8000/rpc", fetch);
        expect(Exit.isSuccess(exit)).toBe(true);
        const asked = seen.filter((request) => request.rpc === undefined);
        expect(asked).toEqual([
            { method: "GET", path: "/health", rpc: undefined, authorization: null },
        ]);
        // The session holds a token, which its query carried; the health check does not carry it,
        // and no RPC asks.
        expect(seen.find((request) => request.rpc === "query")?.authorization).toBe(
            "Bearer a-token",
        );
        expect(seen.some((request) => request.rpc === "ping")).toBe(false);
    });

    test("over HTTP it keeps the path the server is mounted under", async () => {
        const { fetch, seen } = serving(200);
        await healthOverHttp("http://localhost:8000/surreal/rpc", fetch);
        expect(seen.filter((request) => request.rpc === undefined).map((r) => r.path)).toEqual([
            "/surreal/health",
        ]);
    });

    test("over HTTP a server that is not healthy fails it with its status", async () => {
        const { fetch } = serving(500);
        const exit = await healthOverHttp("http://localhost:8000/rpc", fetch);
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" ? found.value._tag : undefined).toBe("SurrealHttpError");
        expect(found._tag === "Some" && "status" in found.value ? found.value.status : 0).toBe(500);
    });

    test("over WebSocket it is a ping, sent as an RPC call", async () => {
        const server = fakeServer();
        await run(
            Effect.gen(function* () {
                const transport = Context.get(
                    yield* Layer.build(
                        WebSocketTransport.layer("ws://localhost:8000/rpc", {
                            dial: server.dial,
                            reconnect: Schedule.recurs(0),
                        }),
                    ),
                    SurrealTransport,
                );
                yield* transport.ready ?? Effect.void;
                const fiber = yield* Effect.forkScoped(
                    transport.request({ method: "ping", params: [] }),
                );
                yield* settle;
                for (const ping of server.pending("ping")) server.result(ping, null);
                yield* Fiber.join(fiber);
            }),
        );
        expect(server.received.map((request) => request.method)).toEqual(["version", "ping"]);
    });

    test("F26: over HTTP the transport's health asks /health, and no RPC", async () => {
        const { fetch, seen } = serving(200);
        const exit = await run(
            Effect.gen(function* () {
                const transport = Context.get(
                    yield* Layer.build(HttpTransport.layer("http://localhost:8000/rpc", { fetch })),
                    SurrealTransport,
                );
                yield* transport.ready ?? Effect.void;
                return yield* Effect.exit(transport.health ?? Effect.void);
            }),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(seen.map((request) => [request.method, request.path, request.rpc])).toEqual([
            ["POST", "/rpc", "version"],
            ["GET", "/health", undefined],
        ]);
    });
});

/** Asks for the server's health over a WebSocket transport at `address`. */
const healthOverWebSocket = (address: WebSocketUrl, fetch: Fetch) => {
    const server = fakeServer();
    const urls: Array<string> = [];
    const recording: Fetch = (input, init) => {
        urls.push(input.toString());
        return fetch(input, init);
    };
    const exit = run(
        Effect.gen(function* () {
            const transport = Context.get(
                yield* Layer.build(
                    WebSocketTransport.layer(address, {
                        dial: server.dial,
                        reconnect: Schedule.recurs(0),
                        health: { fetch: recording },
                    }),
                ),
                SurrealTransport,
            );
            yield* transport.ready ?? Effect.void;
            return yield* Effect.exit(transport.health ?? Effect.void);
        }),
    );
    return { exit, urls, server };
};

describe("F26: the health check over WebSocket asks /health, as 2.2.2 does", () => {
    test("ws becomes http, the mount path is kept, no credential and no RPC", async () => {
        const { fetch, seen } = serving(200);
        const asked = healthOverWebSocket("ws://localhost:8000/surreal/rpc", fetch);
        expect(Exit.isSuccess(await asked.exit)).toBe(true);
        expect(asked.urls).toEqual(["http://localhost:8000/surreal/health"]);
        expect(seen).toEqual([
            { method: "GET", path: "/surreal/health", rpc: undefined, authorization: null },
        ]);
        expect(asked.server.received.map((request) => request.method)).toEqual(["version"]);
    });

    test("wss becomes https", async () => {
        const { fetch } = serving(200);
        const asked = healthOverWebSocket("wss://db.example.com/rpc", fetch);
        await asked.exit;
        expect(asked.urls).toEqual(["https://db.example.com/health"]);
    });

    test("a server that is not healthy fails it with its status", async () => {
        const { fetch } = serving(503);
        const found = Exit.findErrorOption(
            await healthOverWebSocket("ws://localhost:8000/rpc", fetch).exit,
        );
        expect(found._tag === "Some" ? found.value._tag : undefined).toBe("SurrealHttpError");
        expect(found._tag === "Some" && "status" in found.value ? found.value.status : 0).toBe(503);
    });

    test("after the transport closed it fails at once, and one in flight is ended", async () => {
        const server = fakeServer();
        let asked = 0;
        const stall: Fetch = (_input, init) => {
            asked += 1;
            return new Promise<Response>((_resolve, reject) => {
                init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            });
        };
        const outcomes = await run(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const transport = Context.get(
                    yield* Layer.buildWithScope(
                        WebSocketTransport.layer("ws://localhost:8000/rpc", {
                            dial: server.dial,
                            reconnect: Schedule.recurs(0),
                            health: { fetch: stall },
                        }),
                        scope,
                    ),
                    SurrealTransport,
                );
                yield* transport.ready ?? Effect.void;
                const health = transport.health ?? Effect.void;
                const inFlight = yield* Effect.forkScoped(Effect.exit(health));
                yield* settle;
                yield* Scope.close(scope, Exit.void);
                const ended = yield* Fiber.join(inFlight);
                const after = yield* Effect.exit(health);
                const tagOf = (exit: Exit.Exit<void, { readonly _tag: string }>) => {
                    const found = Exit.findErrorOption(exit);
                    return found._tag === "Some" ? found.value._tag : "none";
                };
                return [tagOf(ended), tagOf(after)];
            }),
        );
        expect(outcomes).toEqual([
            "SurrealCallTerminatedError",
            "SurrealConnectionUnavailableError",
        ]);
        expect(asked).toBe(1);
    });
});

/**
 * N06: the health check is under the request timeout, as every other call is. A `/health` that
 * never answers fails it with `SurrealTimeoutError` within `requestTimeout`, and its `fetch` is
 * aborted. The outer limit only stops a test that would otherwise wait for ever.
 */
describe("N06: a /health that never answers", () => {
    /** Answers every RPC, and never answers `/health`, until its request is aborted. */
    const silentHealth = () => {
        let started = 0;
        let aborted = 0;
        const { fetch: rpc } = serving(200);
        const fetch: Fetch = (input, init) => {
            if (!input.pathname.endsWith("/health")) return rpc(input, init);
            started += 1;
            return new Promise((_resolve, reject) => {
                init.signal?.addEventListener("abort", () => {
                    aborted += 1;
                    reject(new Error("aborted"));
                });
            });
        };
        return { fetch, started: () => started, aborted: () => aborted };
    };
    const tagOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
        const found = Exit.findErrorOption(exit);
        return found._tag === "Some" && typeof found.value === "object" && found.value !== null
            ? Reflect.get(found.value, "_tag")
            : "succeeded";
    };
    const bounded = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.timeoutOrElse(effect, {
            duration: "5 seconds",
            orElse: () => Effect.succeed("hung" as const),
        });

    test("over HTTP it fails with SurrealTimeoutError within requestTimeout", async () => {
        const silent = silentHealth();
        const exit = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const transport = Context.get(
                        yield* Layer.build(
                            HttpTransport.layer("http://127.0.0.1:8000/rpc", {
                                fetch: silent.fetch,
                                requestTimeout: "50 millis",
                            }),
                        ),
                        SurrealTransport,
                    );
                    yield* transport.ready ?? Effect.void;
                    return yield* Effect.exit(bounded(transport.health ?? Effect.void));
                }),
            ),
        );
        expect(tagOf(exit)).toBe("SurrealTimeoutError");
        expect(silent.aborted()).toBe(1);
    });

    test("over WebSocket it fails with SurrealTimeoutError within requestTimeout", async () => {
        const silent = silentHealth();
        const server = fakeServer();
        const exit = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const transport = Context.get(
                        yield* Layer.build(
                            WebSocketTransport.layer("ws://127.0.0.1:8000/rpc", {
                                dial: server.dial,
                                reconnect: Schedule.recurs(0),
                                requestTimeout: "50 millis",
                                health: { fetch: silent.fetch },
                            }),
                        ),
                        SurrealTransport,
                    );
                    yield* transport.ready ?? Effect.void;
                    return yield* Effect.exit(bounded(transport.health ?? Effect.void));
                }),
            ),
        );
        expect(tagOf(exit)).toBe("SurrealTimeoutError");
        expect(silent.aborted()).toBe(1);
    });

    for (const route of ["http", "ws"] as const) {
        test(`equal client and ${route} transport deadlines abort /health exactly once`, async () => {
            const silent = silentHealth();
            const requestTimeout = "50 millis";
            const transport =
                route === "http"
                    ? HttpTransport.layer("http://127.0.0.1:8000/rpc", {
                          fetch: silent.fetch,
                          requestTimeout,
                      })
                    : WebSocketTransport.layer("ws://127.0.0.1:8000/rpc", {
                          dial: fakeServer().dial,
                          reconnect: Schedule.recurs(0),
                          requestTimeout,
                          health: { fetch: silent.fetch },
                      });
            const client = Surreal.layer({ requestTimeout }).pipe(Layer.provide(transport));
            const exit = await run(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const call = yield* Effect.forkScoped(Effect.exit(db.health));
                    yield* TestClock.adjust("49 millis");
                    expect(call.pollUnsafe()).toBeUndefined();
                    expect(silent.started()).toBe(1);
                    expect(silent.aborted()).toBe(0);
                    yield* TestClock.adjust("1 millis");
                    return yield* Fiber.join(call);
                }).pipe(Effect.provide(client)),
            );
            expect(tagOf(exit)).toBe("SurrealTimeoutError");
            expect(silent.aborted()).toBe(1);
        });
    }
});

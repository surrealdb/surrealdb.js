/**
 * The server's HTTP endpoints beside `/rpc`, reached through `Capability.Endpoints` from the
 * WebSocket and the HTTP transport, as 2.2.2's `fetchSurreal` reaches `/import`, `/export` and
 * `/ml/export` (`internal/http.ts:147-300`): the endpoint beside the address's `/rpc`, `http` for
 * `ws`, with the session's namespace, database and token. Each request is checked again when it
 * is sent, is under its deadline, is aborted when interrupted and is ended when the transport
 * closes.
 */

import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { AccessToken } from "../../../../sdk/src/Brand.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import {
    SurrealConnectionUnavailableError,
    SurrealEndpointTerminatedError,
    SurrealTimeoutError,
    SurrealUsageError,
} from "../../../../sdk/src/errors.ts";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import { type EndpointRequest, SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { WebSocketTransport } from "../../../../sdk/src/transport/WebSocket.ts";
import { joinBytes } from "../../runtime/suites/bytes.ts";
import { run, settle } from "../transport/clock.ts";
import { fakeServer } from "../transport/fake-server.ts";

const cbor = new CborCodec({});

interface Asked {
    readonly url: string;
    readonly method: string | undefined;
    readonly headers: Headers;
    readonly body: unknown;
    readonly signal: AbortSignal | null | undefined;
}

/**
 * A server behind `fetch`: it answers the RPC calls a sign-in needs, records every request to an
 * endpoint, and answers it with `endpoint`, or never when that is `undefined`.
 */
const httpServer = (endpoint: ((asked: Asked) => Response) | undefined) => {
    const asked: Array<Asked> = [];
    const fetch: Fetch = (input, init) => {
        if (input.pathname.endsWith("/rpc")) {
            const raw = init.body;
            const call =
                raw instanceof ArrayBuffer
                    ? cbor.decode<{ readonly id: unknown; readonly method: string }>(
                          new Uint8Array(raw),
                      )
                    : { id: 0, method: "unknown" };
            const result =
                call.method === "version"
                    ? "surrealdb-3.3.4"
                    : call.method === "signin"
                      ? "alice-token"
                      : null;
            return Promise.resolve(
                new Response(exactBuffer(cbor.encode({ id: call.id, result })), {
                    status: 200,
                    headers: { "Content-Type": CBOR_MEDIA_TYPE },
                }),
            );
        }
        const seen: Asked = {
            url: input.href,
            method: init.method,
            headers: new Headers(init.headers),
            body: init.body,
            signal: init.signal,
        };
        asked.push(seen);
        if (endpoint === undefined) {
            return new Promise<Response>((_, reject) => {
                init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
            });
        }
        return Promise.resolve(endpoint(seen));
    };
    return { fetch, asked };
};

const allowed = () => undefined;

const importing = (overrides: Partial<EndpointRequest> = {}): EndpointRequest => ({
    method: "POST",
    path: "/import",
    headers: { Accept: "application/json", "Content-Type": "text/plain" },
    body: "CREATE a;",
    recheck: allowed,
    ...overrides,
});

describe("Capability.Endpoints over HTTP", () => {
    test("an endpoint is asked beside /rpc with the session's namespace, database and token", async () => {
        const { fetch, asked } = httpServer(() => new Response("done", { status: 200 }));
        const answer = await run(
            Effect.gen(function* () {
                const built = yield* Layer.build(
                    HttpTransport.layer("http://127.0.0.1:8000/base/rpc", { fetch }),
                );
                const transport = Context.get(built, SurrealTransport);
                yield* transport.ready ?? Effect.void;
                yield* transport.request({ method: "use", params: ["n", "d"] });
                yield* transport.request({
                    method: "signin",
                    params: [{ user: "alice", pass: "alice" }],
                });
                return yield* Context.get(built, Capability.Endpoints).request(
                    importing({ search: [["a", "1"]] }),
                );
            }),
        );
        expect(answer.status).toBe(200);
        expect(new TextDecoder().decode(answer.body)).toBe("done");
        expect(asked).toHaveLength(1);
        expect(asked[0]?.url).toBe("http://127.0.0.1:8000/base/import?a=1");
        expect(asked[0]?.method).toBe("POST");
        expect(asked[0]?.body).toBe("CREATE a;");
        expect(asked[0]?.headers.get("Surreal-NS")).toBe("n");
        expect(asked[0]?.headers.get("Surreal-DB")).toBe("d");
        expect(asked[0]?.headers.get("Authorization")).toBe("Bearer alice-token");
        expect(asked[0]?.headers.get("Content-Type")).toBe("text/plain");
    });

    test("a header the session sets replaces the request's own of the same name in any case", async () => {
        const { fetch, asked } = httpServer(() => new Response("done", { status: 200 }));
        await run(
            Effect.gen(function* () {
                const built = yield* Layer.build(HttpTransport.layer("http://h:8000", { fetch }));
                const transport = Context.get(built, SurrealTransport);
                yield* transport.ready ?? Effect.void;
                yield* transport.request({ method: "use", params: ["n", "d"] });
                yield* transport.request({ method: "signin", params: [{ user: "a", pass: "a" }] });
                return yield* Context.get(built, Capability.Endpoints).request(
                    importing({
                        headers: {
                            authorization: "Basic other",
                            "surreal-ns": "x",
                            "SURREAL-DB": "y",
                        },
                    }),
                );
            }),
        );
        const sent = asked[0]?.headers;
        expect(sent?.get("Authorization")).toBe("Bearer alice-token");
        expect(sent?.get("Surreal-NS")).toBe("n");
        expect(sent?.get("Surreal-DB")).toBe("d");
    });

    test("a status other than 200 is an answer, read in full and never sent again", async () => {
        const { fetch, asked } = httpServer(() => new Response("refused", { status: 422 }));
        const answer = await run(
            Effect.gen(function* () {
                const built = yield* Layer.build(HttpTransport.layer("http://h:8000", { fetch }));
                return yield* Context.get(built, Capability.Endpoints).request(importing());
            }),
        );
        expect(answer.status).toBe(422);
        expect(new TextDecoder().decode(answer.body)).toBe("refused");
        expect(asked).toHaveLength(1);
    });

    test("a check that refuses when the request is sent fails it unsent", async () => {
        const { fetch, asked } = httpServer(() => new Response("done"));
        const exit = await run(
            Effect.gen(function* () {
                const built = yield* Layer.build(HttpTransport.layer("http://h:8000", { fetch }));
                return yield* Effect.exit(
                    Context.get(built, Capability.Endpoints).request(
                        importing({
                            recheck: () => new SurrealUsageError({ reason: "session-closed" }),
                        }),
                    ),
                );
            }),
        );
        expect(exit).toEqual(Exit.fail(new SurrealUsageError({ reason: "session-closed" })));
        expect(asked).toHaveLength(0);
    });

    test("a header fetch refuses fails the request unsent, with the header's name", async () => {
        const { fetch, asked } = httpServer(() => new Response("done"));
        const tags = await run(
            Effect.gen(function* () {
                const built = yield* Layer.build(HttpTransport.layer("http://h:8000", { fetch }));
                const transport = Context.get(built, SurrealTransport);
                const endpoints = Context.get(built, Capability.Endpoints);
                const own = yield* Effect.flip(
                    endpoints.request(importing({ headers: { "x-bad": "a\r\nx-injected: 1" } })),
                );
                const streamed = yield* Effect.flip(
                    Stream.runDrain(endpoints.stream(importing({ headers: { "x bad": "1" } }))),
                );
                yield* transport.ready ?? Effect.void;
                yield* transport.request({ method: "use", params: ["名前", "d"] });
                const session = yield* Effect.flip(endpoints.request(importing()));
                return [own, streamed, session].map((failure) =>
                    failure._tag === "SurrealEncodeError" ? failure.path : failure._tag,
                );
            }),
        );
        expect(tags).toEqual(["headers.x-bad", "headers.x bad", "headers.Surreal-NS"]);
        expect(asked).toHaveLength(0);
    });

    test("a method fetch refuses fails the request unsent, at method", async () => {
        const { fetch, asked } = httpServer(() => new Response("done"));
        const failure = await run(
            Effect.gen(function* () {
                const built = yield* Layer.build(HttpTransport.layer("http://h:8000", { fetch }));
                return yield* Effect.flip(
                    Context.get(built, Capability.Endpoints).request(
                        importing({ method: "TRACE", body: undefined }),
                    ),
                );
            }),
        );
        expect(failure._tag === "SurrealEncodeError" && failure.path).toBe("method");
        expect(asked).toHaveLength(0);
    });

    test("a server that never answers fails it at the transport's request timeout, sent", async () => {
        const { fetch, asked } = httpServer(undefined);
        const exit = await run(
            Effect.gen(function* () {
                const built = yield* Layer.build(
                    HttpTransport.layer("http://h:8000", { fetch, requestTimeout: "5 seconds" }),
                );
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(Context.get(built, Capability.Endpoints).request(importing())),
                );
                yield* settle;
                yield* TestClock.adjust("5 seconds");
                return yield* Fiber.join(fiber);
            }),
        );
        expect(exit).toEqual(Exit.fail(new SurrealTimeoutError({ sent: true })));
        expect(asked[0]?.signal?.aborted).toBe(true);
    });

    test("a deadline that passes while the answer is read aborts its download", async () => {
        let signal: AbortSignal | null | undefined;
        const fetch: Fetch = (input, init) => {
            if (input.pathname.endsWith("/rpc")) return httpServer(undefined).fetch(input, init);
            signal = init.signal;
            const endless = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(new Uint8Array([1]));
                    init.signal?.addEventListener("abort", () =>
                        controller.error(init.signal?.reason),
                    );
                },
            });
            return Promise.resolve(new Response(endless, { status: 200 }));
        };
        const exit = await run(
            Effect.gen(function* () {
                const built = yield* Layer.build(
                    HttpTransport.layer("http://h:8000", { fetch, requestTimeout: "5 seconds" }),
                );
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(Context.get(built, Capability.Endpoints).request(importing())),
                );
                yield* settle;
                yield* TestClock.adjust("5 seconds");
                return yield* Fiber.join(fiber);
            }),
        );
        expect(exit).toEqual(Exit.fail(new SurrealTimeoutError({ sent: true })));
        expect(signal?.aborted).toBe(true);
    });

    test("the request's own deadline replaces the transport's", async () => {
        const { fetch } = httpServer(undefined);
        const exit = await run(
            Effect.gen(function* () {
                const built = yield* Layer.build(
                    HttpTransport.layer("http://h:8000", { fetch, requestTimeout: "5 seconds" }),
                );
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(
                        Context.get(built, Capability.Endpoints).request(
                            importing({ timeout: "1 minute" }),
                        ),
                    ),
                );
                yield* settle;
                yield* TestClock.adjust("30 seconds");
                const early = fiber.pollUnsafe();
                yield* TestClock.adjust("30 seconds");
                return { early, exit: yield* Fiber.join(fiber) };
            }),
        );
        expect(exit.early).toBeUndefined();
        expect(exit.exit).toEqual(Exit.fail(new SurrealTimeoutError({ sent: true })));
    });

    test("interrupting it aborts its fetch", async () => {
        const { fetch, asked } = httpServer(undefined);
        await run(
            Effect.gen(function* () {
                const built = yield* Layer.build(HttpTransport.layer("http://h:8000", { fetch }));
                const fiber = yield* Effect.forkScoped(
                    Context.get(built, Capability.Endpoints).request(importing()),
                );
                yield* settle;
                yield* Fiber.interrupt(fiber);
            }),
        );
        expect(asked).toHaveLength(1);
        expect(asked[0]?.signal?.aborted).toBe(true);
    });

    test("closing the transport ends one in flight, and refuses one after, unsent", async () => {
        const { fetch, asked } = httpServer(undefined);
        const outcome = await run(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const built = yield* Layer.buildWithScope(
                    HttpTransport.layer("http://h:8000", { fetch }),
                    scope,
                );
                const endpoints = Context.get(built, Capability.Endpoints);
                const fiber = yield* Effect.forkScoped(Effect.exit(endpoints.request(importing())));
                yield* settle;
                yield* Scope.close(scope, Exit.void);
                const during = yield* Fiber.join(fiber);
                const after = yield* Effect.exit(endpoints.request(importing()));
                return { during, after };
            }),
        );
        expect(outcome.during).toEqual(
            Exit.fail(new SurrealEndpointTerminatedError({ path: "/import", reason: "closed" })),
        );
        expect(outcome.after).toEqual(
            Exit.fail(new SurrealConnectionUnavailableError({ reason: "closed" })),
        );
        expect(asked).toHaveLength(1);
    });
});

describe("Capability.Endpoints over WebSocket", () => {
    test("an endpoint is asked over HTTP beside the socket's address, as the session", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const { fetch, asked } = httpServer(() => new Response("done", { status: 200 }));
        const answer = await run(
            Effect.gen(function* () {
                const built = yield* Layer.build(
                    WebSocketTransport.layer("wss://db.example.com/base/rpc", {
                        dial: server.dial,
                        reconnect: Schedule.recurs(0),
                        endpoints: { fetch },
                    }),
                );
                const transport = Context.get(built, SurrealTransport);
                yield* transport.ready ?? Effect.void;
                const use = yield* Effect.forkScoped(
                    transport.request({ method: "use", params: ["n", "d"] }),
                );
                yield* settle;
                for (const each of server.pending("use")) server.result(each, null);
                yield* Fiber.join(use);
                const signin = yield* Effect.forkScoped(
                    transport.request({
                        method: "signin",
                        params: [{ user: "alice", pass: "alice" }],
                    }),
                );
                yield* settle;
                for (const each of server.pending("signin")) server.result(each, "alice-token");
                yield* Fiber.join(signin);
                return yield* Context.get(built, Capability.Endpoints).request(
                    importing({ method: "GET", path: "/export", body: undefined }),
                );
            }),
        );
        expect(answer.status).toBe(200);
        expect(asked).toHaveLength(1);
        expect(asked[0]?.url).toBe("https://db.example.com/base/export");
        expect(asked[0]?.method).toBe("GET");
        expect(asked[0]?.headers.get("Surreal-NS")).toBe("n");
        expect(asked[0]?.headers.get("Surreal-DB")).toBe("d");
        expect(asked[0]?.headers.get("Authorization")).toBe("Bearer alice-token");
    });

    test("a server that never answers fails it at the transport's request timeout, sent", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const { fetch, asked } = httpServer(undefined);
        const exit = await run(
            Effect.gen(function* () {
                const built = yield* Layer.build(
                    WebSocketTransport.layer("ws://h:8000/rpc", {
                        dial: server.dial,
                        reconnect: Schedule.recurs(0),
                        requestTimeout: "5 seconds",
                        endpoints: { fetch },
                    }),
                );
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(Context.get(built, Capability.Endpoints).request(importing())),
                );
                yield* settle;
                yield* TestClock.adjust("5 seconds");
                return yield* Fiber.join(fiber);
            }),
        );
        expect(exit).toEqual(Exit.fail(new SurrealTimeoutError({ sent: true })));
        expect(asked[0]?.url).toBe("http://h:8000/import");
        expect(asked[0]?.signal?.aborted).toBe(true);
    });

    test("closing the connection ends one in flight", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const { fetch } = httpServer(undefined);
        const exit = await run(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const built = yield* Layer.buildWithScope(
                    WebSocketTransport.layer("ws://h:8000/rpc", {
                        dial: server.dial,
                        reconnect: Schedule.recurs(0),
                        endpoints: { fetch },
                    }),
                    scope,
                );
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(Context.get(built, Capability.Endpoints).request(importing())),
                );
                yield* settle;
                yield* Scope.close(scope, Exit.void);
                return yield* Fiber.join(fiber);
            }),
        );
        expect(exit).toEqual(
            Exit.fail(new SurrealEndpointTerminatedError({ path: "/import", reason: "closed" })),
        );
    });
});

describe("a token the server refuses with 401 at an endpoint, over HTTP", () => {
    /** Accepts only `fresh` at its endpoints; the first sign-in gives `stale`, the next `fresh`. */
    const renewing = () => {
        const bearers: Array<string | null> = [];
        let signins = 0;
        const fetch: Fetch = (input, init) => {
            if (input.pathname.endsWith("/rpc")) {
                const raw = init.body;
                const call =
                    raw instanceof ArrayBuffer
                        ? cbor.decode<{ readonly id: unknown; readonly method: string }>(
                              new Uint8Array(raw),
                          )
                        : { id: 0, method: "unknown" };
                if (call.method === "signin") signins += 1;
                const result =
                    call.method === "version"
                        ? "surrealdb-3.3.4"
                        : call.method === "signin"
                          ? signins === 1
                              ? "stale"
                              : "fresh"
                          : null;
                return Promise.resolve(
                    new Response(exactBuffer(cbor.encode({ id: call.id, result })), {
                        status: 200,
                        headers: { "Content-Type": CBOR_MEDIA_TYPE },
                    }),
                );
            }
            const bearer = new Headers(init.headers).get("Authorization");
            bearers.push(bearer);
            return Promise.resolve(
                bearer === "Bearer fresh"
                    ? new Response("done", { status: 200 })
                    : new Response("token expired", { status: 401 }),
            );
        };
        return { fetch, bearers };
    };

    const afterSignin = (fetch: Fetch, body: EndpointRequest["body"]) =>
        run(
            Effect.gen(function* () {
                const built = yield* Layer.build(HttpTransport.layer("http://h:8000", { fetch }));
                const transport = Context.get(built, SurrealTransport);
                yield* transport.ready ?? Effect.void;
                yield* transport.request({ method: "signin", params: [{ user: "r", pass: "r" }] });
                yield* transport.credentials?.(
                    undefined,
                    Effect.succeed({ username: "r", password: Redacted.make("r") }),
                ) ?? Effect.void;
                return yield* Context.get(built, Capability.Endpoints).request(importing({ body }));
            }),
        );

    test("is renewed through the credentials provider, and the request is sent again once", async () => {
        const { fetch, bearers } = renewing();
        const answer = await afterSignin(fetch, "OPTION IMPORT;");
        expect(answer.status).toBe(200);
        expect(bearers).toEqual(["Bearer stale", "Bearer fresh"]);
    });

    test("a streamed answer refused at its head is renewed, and the request is sent again once", async () => {
        const { fetch, bearers } = renewing();
        const chunks = await run(
            Effect.gen(function* () {
                const built = yield* Layer.build(HttpTransport.layer("http://h:8000", { fetch }));
                const transport = Context.get(built, SurrealTransport);
                yield* transport.ready ?? Effect.void;
                yield* transport.request({ method: "signin", params: [{ user: "r", pass: "r" }] });
                yield* transport.credentials?.(
                    undefined,
                    Effect.succeed({ username: "r", password: Redacted.make("r") }),
                ) ?? Effect.void;
                return yield* Stream.runCollect(
                    Context.get(built, Capability.Endpoints).stream(importing()),
                );
            }),
        );
        expect(new TextDecoder().decode(joinBytes([...chunks]))).toBe("done");
        expect(bearers).toEqual(["Bearer stale", "Bearer fresh"]);
    });

    test("a session the caller signed in itself since is not renewed: the 401 is the answer", async () => {
        const bearers: Array<string | null> = [];
        const signins: Array<unknown> = [];
        const fetch: Fetch = (input, init) => {
            if (input.pathname.endsWith("/rpc")) {
                const raw = init.body;
                const call =
                    raw instanceof ArrayBuffer
                        ? cbor.decode<{
                              readonly id: unknown;
                              readonly method: string;
                              readonly params?: ReadonlyArray<{ readonly user?: string }>;
                          }>(new Uint8Array(raw))
                        : { id: 0, method: "unknown" };
                if (call.method === "signin") signins.push(call.params?.[0]?.user);
                const result =
                    call.method === "version"
                        ? "surrealdb-3.3.4"
                        : call.method === "signin"
                          ? call.params?.[0]?.user === "other"
                              ? "mine"
                              : "stale"
                          : null;
                return Promise.resolve(
                    new Response(exactBuffer(cbor.encode({ id: call.id, result })), {
                        status: 200,
                        headers: { "Content-Type": CBOR_MEDIA_TYPE },
                    }),
                );
            }
            bearers.push(new Headers(init.headers).get("Authorization"));
            return Promise.resolve(new Response("token expired", { status: 401 }));
        };
        const answer = await run(
            Effect.gen(function* () {
                const built = yield* Layer.build(HttpTransport.layer("http://h:8000", { fetch }));
                const transport = Context.get(built, SurrealTransport);
                yield* transport.ready ?? Effect.void;
                yield* transport.request({ method: "signin", params: [{ user: "r", pass: "r" }] });
                yield* transport.credentials?.(
                    undefined,
                    Effect.succeed({ username: "r", password: Redacted.make("r") }),
                ) ?? Effect.void;
                // The caller signs in as someone else: the session is no longer the provider's.
                yield* transport.request({
                    method: "signin",
                    params: [{ user: "other", pass: "other" }],
                });
                return yield* Context.get(built, Capability.Endpoints).request(importing());
            }),
        );
        expect(answer.status).toBe(401);
        expect(bearers).toEqual(["Bearer mine"]);
        expect(signins).toEqual(["r", "other"]);
    });

    test("a streamed answer whose body is a stream is never sent again: it fails with the 401", async () => {
        const { fetch, bearers } = renewing();
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode("OPTION IMPORT;"));
                controller.close();
            },
        });
        const failure = await run(
            Effect.gen(function* () {
                const built = yield* Layer.build(HttpTransport.layer("http://h:8000", { fetch }));
                const transport = Context.get(built, SurrealTransport);
                yield* transport.ready ?? Effect.void;
                yield* transport.request({ method: "signin", params: [{ user: "r", pass: "r" }] });
                yield* transport.credentials?.(
                    undefined,
                    Effect.succeed({ username: "r", password: Redacted.make("r") }),
                ) ?? Effect.void;
                return yield* Effect.flip(
                    Stream.runDrain(
                        Context.get(built, Capability.Endpoints).stream(importing({ body })),
                    ),
                );
            }),
        );
        expect(failure._tag === "SurrealHttpError" && failure.status).toBe(401);
        expect(bearers).toEqual(["Bearer stale"]);
    });

    test("a body that is a stream is never sent again: the 401 is the answer", async () => {
        const { fetch, bearers } = renewing();
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode("OPTION IMPORT;"));
                controller.close();
            },
        });
        const answer = await afterSignin(fetch, stream);
        expect(answer.status).toBe(401);
        expect(bearers).toEqual(["Bearer stale"]);
    });
});

describe("a token the server refuses with 401 at an endpoint, over WebSocket", () => {
    /** Signs in as `stale`, hands the session to `provider`, then runs `then`. */
    const overSocket = <A, E>(
        provider: Effect.Effect<
            { username: string; password: Redacted.Redacted<string> } | AccessToken
        >,
        then: (
            built: Context.Context<SurrealTransport | Capability.Endpoints>,
            server: ReturnType<typeof fakeServer>,
        ) => Effect.Effect<A, E, Scope.Scope>,
    ) => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const bearers: Array<string | null> = [];
        const fetch: Fetch = (_input, init) => {
            const bearer = new Headers(init.headers).get("Authorization");
            bearers.push(bearer);
            return Promise.resolve(
                bearer === "Bearer fresh"
                    ? new Response("done", { status: 200 })
                    : new Response("token expired", { status: 401 }),
            );
        };
        const outcome = run(
            Effect.gen(function* () {
                const built = yield* Layer.build(
                    WebSocketTransport.layer("wss://db.example.com/rpc", {
                        dial: server.dial,
                        reconnect: Schedule.recurs(0),
                        endpoints: { fetch },
                    }),
                );
                const transport = Context.get(built, SurrealTransport);
                yield* transport.ready ?? Effect.void;
                const signin = yield* Effect.forkScoped(
                    transport.request({ method: "signin", params: [{ user: "r", pass: "r" }] }),
                );
                yield* settle;
                for (const each of server.pending("signin")) server.result(each, "stale");
                yield* Fiber.join(signin);
                yield* transport.credentials?.(undefined, provider) ?? Effect.void;
                return yield* then(built, server);
            }),
        );
        return { outcome, bearers };
    };

    test("a provider that gives a token authenticates the socket with it, and the request goes again", async () => {
        const { outcome, bearers } = overSocket(
            Effect.succeed(AccessToken(Redacted.make("fresh"))),
            (built, server) =>
                Effect.gen(function* () {
                    const asked = yield* Effect.forkScoped(
                        Context.get(built, Capability.Endpoints).request(importing()),
                    );
                    yield* settle;
                    const authenticated = server.pending("authenticate");
                    for (const each of authenticated) server.result(each, null);
                    const answer = yield* Fiber.join(asked);
                    return { answer, authenticated: authenticated.length };
                }),
        );
        const result = await outcome;
        expect(result.answer.status).toBe(200);
        expect(result.authenticated).toBe(1);
        expect(bearers).toEqual(["Bearer stale", "Bearer fresh"]);
    });

    test("a session the caller signed in itself since is not renewed: the 401 is the answer", async () => {
        const { outcome, bearers } = overSocket(
            Effect.succeed({ username: "r", password: Redacted.make("r") }),
            (built, server) =>
                Effect.gen(function* () {
                    const transport = Context.get(built, SurrealTransport);
                    // The caller signs in as someone else: the session is no longer the provider's.
                    const own = yield* Effect.forkScoped(
                        transport.request({
                            method: "signin",
                            params: [{ user: "other", pass: "other" }],
                        }),
                    );
                    yield* settle;
                    for (const each of server.pending("signin")) server.result(each, "mine");
                    yield* Fiber.join(own);
                    const asked = yield* Effect.forkScoped(
                        Context.get(built, Capability.Endpoints).request(importing()),
                    );
                    yield* settle;
                    const renewals = server.pending("signin").length;
                    const answer = yield* Fiber.join(asked);
                    return { answer, renewals };
                }),
        );
        const result = await outcome;
        expect(result.answer.status).toBe(401);
        expect(result.renewals).toBe(0);
        expect(bearers).toEqual(["Bearer mine"]);
    });

    test("the renewal's sign-in is not written while the caller's own sign-in is out", async () => {
        const { outcome, bearers } = overSocket(
            Effect.succeed({ username: "r", password: Redacted.make("r") }),
            (built, server) =>
                Effect.gen(function* () {
                    const transport = Context.get(built, SurrealTransport);
                    // The caller's sign-in is written, and not yet answered, when the 401 comes.
                    const own = yield* Effect.forkScoped(
                        transport.request({
                            method: "signin",
                            params: [{ user: "other", pass: "other" }],
                        }),
                    );
                    yield* settle;
                    const asked = yield* Effect.forkScoped(
                        Context.get(built, Capability.Endpoints).request(importing()),
                    );
                    yield* settle;
                    const written = server.pending("signin").length;
                    for (const each of server.pending("signin")) server.result(each, "mine");
                    const answer = yield* Fiber.join(asked);
                    yield* Fiber.join(own);
                    const held = (yield* transport.session(undefined).current)?.access;
                    return { answer, written, held };
                }),
        );
        const result = await outcome;
        expect(result.written).toBe(1);
        expect(result.answer.status).toBe(401);
        expect(result.held === undefined ? undefined : Redacted.value(result.held)).toBe("mine");
        expect(bearers).toEqual(["Bearer stale"]);
    });

    test("a provider that never answers leaves the 401 as the answer at the request's deadline", async () => {
        const { outcome, bearers } = overSocket(Effect.never, (built) =>
            Effect.gen(function* () {
                const asked = yield* Effect.forkScoped(
                    Context.get(built, Capability.Endpoints).request(
                        importing({ timeout: "5 seconds" }),
                    ),
                );
                yield* settle;
                yield* TestClock.adjust("5 seconds");
                return yield* Fiber.join(asked);
            }),
        );
        const answer = await outcome;
        expect(answer.status).toBe(401);
        expect(bearers).toEqual(["Bearer stale"]);
    });

    test("a streamed answer refused at its head is renewed on the socket, and sent again once", async () => {
        const { outcome, bearers } = overSocket(
            Effect.succeed({ username: "r", password: Redacted.make("r") }),
            (built, server) =>
                Effect.gen(function* () {
                    const streamed = yield* Effect.forkScoped(
                        Stream.runCollect(
                            Context.get(built, Capability.Endpoints).stream(importing()),
                        ),
                    );
                    yield* settle;
                    for (const each of server.pending("signin")) server.result(each, "fresh");
                    return yield* Fiber.join(streamed);
                }),
        );
        const chunks = await outcome;
        expect(new TextDecoder().decode(joinBytes([...chunks]))).toBe("done");
        expect(bearers).toEqual(["Bearer stale", "Bearer fresh"]);
    });

    test("is renewed on the socket through the credentials provider, and the request is sent again once", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const bearers: Array<string | null> = [];
        const fetch: Fetch = (_input, init) => {
            const bearer = new Headers(init.headers).get("Authorization");
            bearers.push(bearer);
            return Promise.resolve(
                bearer === "Bearer fresh"
                    ? new Response("done", { status: 200 })
                    : new Response("token expired", { status: 401 }),
            );
        };
        const outcome = await run(
            Effect.gen(function* () {
                const built = yield* Layer.build(
                    WebSocketTransport.layer("wss://db.example.com/rpc", {
                        dial: server.dial,
                        reconnect: Schedule.recurs(0),
                        endpoints: { fetch },
                    }),
                );
                const transport = Context.get(built, SurrealTransport);
                yield* transport.ready ?? Effect.void;
                const signin = yield* Effect.forkScoped(
                    transport.request({ method: "signin", params: [{ user: "r", pass: "r" }] }),
                );
                yield* settle;
                for (const each of server.pending("signin")) server.result(each, "stale");
                yield* Fiber.join(signin);
                yield* transport.credentials?.(
                    undefined,
                    Effect.succeed({ username: "r", password: Redacted.make("r") }),
                ) ?? Effect.void;
                const asked = yield* Effect.forkScoped(
                    Context.get(built, Capability.Endpoints).request(importing()),
                );
                yield* settle;
                const renewals = server.pending("signin");
                for (const each of renewals) server.result(each, "fresh");
                const answer = yield* Fiber.join(asked);
                const view = yield* transport.session(undefined).current;
                const access = view?.access === undefined ? undefined : Redacted.value(view.access);
                return { answer, renewals: renewals.length, access };
            }),
        );
        expect(outcome.answer.status).toBe(200);
        expect(outcome.renewals).toBe(1);
        // The session holds the renewed token, where every reader of it looks.
        expect(outcome.access).toBe("fresh");
        expect(bearers).toEqual(["Bearer stale", "Bearer fresh"]);
    });
});

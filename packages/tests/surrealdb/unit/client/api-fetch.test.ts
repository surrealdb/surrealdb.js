/**
 * `api({ endpoint: true })` through the HTTP transport's own `fetch`, as 2.x's
 * `unit/api-http.test.ts` read what `fetch` was given: a binary view sends only its bytes, and a
 * CBOR answer decodes SurrealDB's own values. A `fetch` stands in for the server.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec, RecordId } from "@surrealdb/sqon";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { Database, Namespace } from "../../../../sdk/src/Brand.ts";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import { WebSocketTransport } from "../../../../sdk/src/transport/WebSocket.ts";
import type { HttpUrl } from "../../../../sdk/src/Url.ts";
import { answer, fakeServer } from "../transport/fake-server.ts";

const cbor = new CborCodec({});

/** What `fetch` was given for one request to an endpoint. */
interface Asked {
    readonly url: string;
    readonly body: unknown;
    readonly redirect: RequestRedirect | undefined;
}

/** A server behind `fetch`: it answers the RPC calls, and each endpoint with `answer`. */
const server = (answer: () => Response | undefined) => {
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
            const result = call.method === "version" ? "surrealdb-3.3.4" : null;
            return Promise.resolve(
                new Response(exactBuffer(cbor.encode({ id: call.id, result })), {
                    status: 200,
                    headers: { "Content-Type": CBOR_MEDIA_TYPE },
                }),
            );
        }
        asked.push({ url: input.href, body: init.body, redirect: init.redirect });
        const answered = answer();
        // No answer, and the signal is ignored, as 2.x's case has it.
        return answered === undefined ? new Promise<Response>(() => {}) : Promise.resolve(answered);
    };
    return { fetch, asked };
};

const clientOn = (
    fetch: Fetch,
    requestTimeout?: Duration.Input,
    url: HttpUrl = "http://127.0.0.1:8000/rpc",
) =>
    Surreal.layer({
        namespace: Namespace("shop"),
        database: Database("main"),
        ...(requestTimeout === undefined ? {} : { requestTimeout }),
    }).pipe(Layer.provideMerge(HttpTransport.layer(url, { fetch })));

/** The bytes `fetch` was given as a body: an `ArrayBuffer` of their own, as the transport sends them. */
const bytesOf = (body: unknown) =>
    body instanceof ArrayBuffer ? new Uint8Array(body) : new Uint8Array();

describe("api through the endpoint, over HTTP's fetch", () => {
    test("sends only the bytes in a binary request view (2.x: the same)", async () => {
        const { fetch, asked } = server(
            () =>
                new Response(exactBuffer(cbor.encode(true)), {
                    status: 200,
                    headers: { "Content-Type": CBOR_MEDIA_TYPE },
                }),
        );
        const view = new Uint8Array([0, 1, 2, 3, 0]).subarray(1, 4);
        await Effect.runPromise(
            Effect.scoped(
                Effect.flatMap(Surreal, (db) =>
                    db.api({ endpoint: true }).post("/upload", {
                        body: view,
                        headers: { "content-type": "application/octet-stream" },
                    }),
                ).pipe(Effect.provide(clientOn(fetch))),
            ),
        );
        expect(asked.map((request) => request.url)).toEqual([
            "http://127.0.0.1:8000/api/shop/main/upload",
        ]);
        expect(bytesOf(asked[0]?.body)).toEqual(new Uint8Array([1, 2, 3]));
    });

    test("a falsy CBOR body is sent, and a record id is answered as one (2.x: the same)", async () => {
        const { fetch, asked } = server(
            () =>
                new Response(exactBuffer(cbor.encode(new RecordId("user", "ada"))), {
                    status: 201,
                    headers: { "Content-Type": CBOR_MEDIA_TYPE },
                }),
        );
        const answered = await Effect.runPromise(
            Effect.scoped(
                Effect.flatMap(Surreal, (db) =>
                    db.api({ endpoint: true }).post("/users", { body: false, value: true }),
                ).pipe(Effect.provide(clientOn(fetch))),
            ),
        );
        expect(answered).toEqual(new RecordId("user", "ada"));
        expect(cbor.decode<unknown>(bytesOf(asked[0]?.body))).toBe(false);
    });

    test("a redirect is the API's answer, not followed (2.x: uses manual redirects)", async () => {
        const { fetch, asked } = server(
            () => new Response(null, { status: 307, headers: { location: "/elsewhere" } }),
        );
        const answered = await Effect.runPromise(
            Effect.scoped(
                Effect.flatMap(Surreal, (db) =>
                    db.api({ endpoint: true }).post("/moved", { body: { a: 1 } }),
                ).pipe(Effect.provide(clientOn(fetch))),
            ),
        );
        expect(answered.status).toBe(307);
        expect(answered.headers.location).toBe("/elsewhere");
        expect(asked.map((request) => request.redirect)).toEqual(["manual"]);
    });

    test("request timeouts stop waiting even when fetch ignores signals (2.x: the same)", async () => {
        const { fetch, asked } = server(() => undefined);
        const exit = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.flatMap(Surreal, (db) => db.api({ endpoint: true }).get("/hello")).pipe(
                    Effect.provide(clientOn(fetch, "50 millis")),
                ),
            ),
        );
        expect(Exit.isFailure(exit) ? Exit.findErrorOption(exit) : exit).toMatchObject({
            value: { _tag: "SurrealTimeoutError", sent: true },
        });
        expect(asked).toHaveLength(1);
    });

    test("preserves a proxy's base path and the query parameters (2.x: the same)", async () => {
        const { fetch, asked } = server(
            () =>
                new Response(exactBuffer(cbor.encode(true)), {
                    status: 200,
                    headers: { "Content-Type": CBOR_MEDIA_TYPE },
                }),
        );
        await Effect.runPromise(
            Effect.scoped(
                Effect.flatMap(Surreal, (db) =>
                    db.api({ endpoint: true }).get("/users/ada", { query: { page: "2" } }),
                ).pipe(
                    Effect.provide(
                        clientOn(fetch, undefined, "http://127.0.0.1:8000/proxy/db/rpc"),
                    ),
                ),
            ),
        );
        expect(asked.map((request) => request.url)).toEqual([
            "http://127.0.0.1:8000/proxy/db/api/shop/main/users/ada?page=2",
        ]);
    });
});

describe("api through the endpoint, over WebSocket's fetch", () => {
    test("goes over HTTPS beside a wss address, under its base path, with only a view's bytes", async () => {
        const socket = fakeServer({ version: "surrealdb-3.3.4" });
        const { fetch, asked } = server(
            () =>
                new Response(exactBuffer(cbor.encode(true)), {
                    status: 200,
                    headers: { "Content-Type": CBOR_MEDIA_TYPE },
                }),
        );
        const layer = Surreal.layer({
            namespace: Namespace("shop"),
            database: Database("main"),
        }).pipe(
            Layer.provideMerge(
                WebSocketTransport.layer("wss://db.example.com/base/rpc", {
                    dial: socket.dial,
                    reconnect: Schedule.recurs(0),
                    endpoints: { fetch },
                }),
            ),
        );
        // The server's side of the socket: every `use` is answered as it comes.
        const serve = Stream.runForEach(
            Stream.iterate(0, (n) => n + 1),
            () =>
                Effect.andThen(
                    Effect.sleep("1 millis"),
                    Effect.sync(() => answer(socket, "use", null)),
                ),
        );
        const view = new Uint8Array([0, 1, 2, 3, 0]).subarray(1, 4);
        const call = Effect.flatMap(Surreal, (db) =>
            db.api({ endpoint: true }).post("/upload", {
                body: view,
                headers: { "content-type": "application/octet-stream" },
                query: { page: "2" },
            }),
        );
        await Effect.runPromise(
            Effect.scoped(
                Effect.andThen(Effect.forkScoped(serve), call.pipe(Effect.provide(layer))),
            ),
        );
        expect(asked.map((request) => request.url)).toEqual([
            "https://db.example.com/base/api/shop/main/upload?page=2",
        ]);
        expect(bytesOf(asked[0]?.body)).toEqual(new Uint8Array([1, 2, 3]));
        // As over HTTP, a redirect is the API's answer: 2.x used manual redirects.
        expect(asked.map((request) => request.redirect)).toEqual(["manual"]);
    });
});

/**
 * 2.2.2's `HttpConnectionError#statusText`: `SurrealHttpError` keeps the answer's status text
 * beside its status, for an RPC call, for the `/health` endpoint and for a refused import or
 * export, and has none when the answer gave none. Behaviour over a scripted `fetch`, so example tests.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type * as Capability from "../../../../sdk/src/Capability.ts";
import { SurrealHttpError } from "../../../../sdk/src/errors.ts";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";

const cbor = new CborCodec({});

/** A server that answers `version`, and refuses every other call and `/health` with `status`. */
const refusing =
    (status: number, statusText: string): Fetch =>
    (input, init) => {
        const raw = init.body;
        const method =
            raw instanceof ArrayBuffer
                ? cbor.decode<{ readonly method: string }>(new Uint8Array(raw)).method
                : "health";
        if (method === "version") {
            const id = cbor.decode<{ readonly id: unknown }>(
                new Uint8Array(raw instanceof ArrayBuffer ? raw : new ArrayBuffer(0)),
            ).id;
            return Promise.resolve(
                new Response(exactBuffer(cbor.encode({ id, result: "surrealdb-3.3.4" })), {
                    status: 200,
                    headers: { "Content-Type": CBOR_MEDIA_TYPE },
                }),
            );
        }
        return Promise.resolve(new Response(`refused ${String(input)}`, { status, statusText }));
    };

const failed = (fetch: Fetch, method: "query" | "ping") =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const transport = Context.get(
                    yield* Layer.build(HttpTransport.layer("http://127.0.0.1:8000/rpc", { fetch })),
                    SurrealTransport,
                );
                yield* transport.ready ?? Effect.void;
                const exit = yield* Effect.exit(
                    transport.request({
                        method,
                        params: method === "query" ? ["RETURN 1"] : [],
                    }),
                );
                const found = Exit.findErrorOption(exit);
                return found._tag === "Some" && found.value instanceof SurrealHttpError
                    ? found.value
                    : undefined;
            }),
        ),
    );

describe("SurrealHttpError keeps the status text (2.2.2 HttpConnectionError#statusText)", () => {
    test("of a refused call", async () => {
        const error = await failed(refusing(502, "Bad Gateway"), "query");
        expect(error?.status).toBe(502);
        expect(error?.statusText).toBe("Bad Gateway");
    });

    test("of a refused /health", async () => {
        const error = await failed(refusing(503, "Service Unavailable"), "ping");
        expect(error?.status).toBe(503);
        expect(error?.statusText).toBe("Service Unavailable");
    });

    test("and has none when the answer gave none", async () => {
        const error = await failed(refusing(500, ""), "query");
        expect(error?.status).toBe(500);
        expect(error !== undefined && "statusText" in error).toBe(false);
    });
});

/** A server that answers every RPC call, and refuses every endpoint with `status`. */
const refusingEndpoints =
    (status: number, statusText: string): Fetch =>
    (input, init) => {
        if (!input.pathname.endsWith("/rpc")) {
            return Promise.resolve(new Response("refused", { status, statusText }));
        }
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
    };

/** The `SurrealHttpError` a transfer over HTTP failed with, or `undefined`. */
const transferFailed = (
    fetch: Fetch,
    use: (db: Surreal["Service"]) => Effect.Effect<unknown, unknown, Capability.Transfer>,
) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const exit = yield* Effect.exit(use(yield* Surreal));
                const found = Exit.findErrorOption(exit);
                return found._tag === "Some" && found.value instanceof SurrealHttpError
                    ? found.value
                    : undefined;
            }),
        ).pipe(
            Effect.provide(
                Surreal.layer().pipe(
                    Layer.provideMerge(HttpTransport.layer("http://127.0.0.1:8000/rpc", { fetch })),
                ),
            ),
        ),
    );

describe("SurrealHttpError of a transfer keeps the status text (2.2.2 fetchSurreal)", () => {
    test("of a refused import", async () => {
        const error = await transferFailed(refusingEndpoints(403, "Forbidden"), (db) =>
            db.import("OPTION IMPORT;"),
        );
        expect(error?.status).toBe(403);
        expect(error?.statusText).toBe("Forbidden");
    });

    test("of a refused export", async () => {
        const error = await transferFailed(refusingEndpoints(500, "Internal Server Error"), (db) =>
            db.export(),
        );
        expect(error?.status).toBe(500);
        expect(error?.statusText).toBe("Internal Server Error");
    });

    test("of a refused streamed export", async () => {
        const error = await transferFailed(refusingEndpoints(502, "Bad Gateway"), (db) =>
            Stream.runCollect(db.exportStream()),
        );
        expect(error?.status).toBe(502);
        expect(error?.statusText).toBe("Bad Gateway");
    });

    test("and has none when the answer gave none", async () => {
        const error = await transferFailed(refusingEndpoints(500, ""), (db) => db.export());
        expect(error?.status).toBe(500);
        expect(error !== undefined && "statusText" in error).toBe(false);
    });
});

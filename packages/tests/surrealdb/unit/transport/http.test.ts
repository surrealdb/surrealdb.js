/**
 * The HTTP transport against a fake `fetch`: its endpoints, headers, format negotiation, the
 * methods it answers itself, and cancellation by interruption.
 *
 * The types say that HTTP takes an HTTP address and no reconnect schedule, and what a call can
 * fail with (`typecheck/transport/http.ts`). These tests cover the rules of 2.2.2 a type cannot.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { AccessToken, Database, Namespace } from "../../../../sdk/src/Brand.ts";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import {
    CBOR_MEDIA_TYPE,
    CBOR2_MEDIA_TYPE,
    endpointOf,
    isCbor2MediaType,
    isLocal,
    paramsOf,
} from "../../../../sdk/src/internal/http.ts";
import { type Fetch, make } from "../../../../sdk/src/transport/Http.ts";

const url = "http://127.0.0.1:8000/rpc";
const cbor = new CborCodec({});

/** A value encoded as a body a `Response` takes. */
const frame = (codec: CborCodec, value: unknown): ArrayBuffer => exactBuffer(codec.encode(value));

interface Seen {
    readonly url: string;
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body: Record<string, unknown> | undefined;
    readonly signal: AbortSignal | undefined;
}

/** A `fetch` that records each request and answers with what `answer` gives. */
const fakeFetch = (
    answer: (seen: Seen) => Response = (seen) =>
        new Response(frame(cbor, { id: seen.body?.id, result: "ok" }), {
            status: 200,
            headers: { "Content-Type": CBOR_MEDIA_TYPE },
        }),
) => {
    const seen: Array<Seen> = [];
    const fetch: Fetch = (input, init) => {
        const headers = Object.fromEntries(new Headers(init.headers).entries());
        const raw = init.body;
        const body =
            raw instanceof ArrayBuffer
                ? cbor.decode<Record<string, unknown>>(new Uint8Array(raw))
                : undefined;
        const request: Seen = {
            url: input.toString(),
            method: init.method ?? "GET",
            headers,
            body,
            signal: init.signal ?? undefined,
        };
        seen.push(request);
        return Promise.resolve(answer(request));
    };
    return { fetch, seen };
};

describe("the endpoints of 2.2.2 (rpc.ts)", () => {
    test("rpc is the address; the others sit beside it", () => {
        const base = "https://db.example.com/surreal/rpc";
        expect(endpointOf(base, { kind: "rpc" }).toString()).toBe(base);
        expect(endpointOf(base, { kind: "health" }).pathname).toBe("/surreal/health");
        expect(endpointOf(base, { kind: "import" }).pathname).toBe("/surreal/import");
        expect(endpointOf(base, { kind: "export" }).pathname).toBe("/surreal/export");
        expect(endpointOf(base, { kind: "ml-export", name: "m", version: "1" }).pathname).toBe(
            "/surreal/ml/export/m/1",
        );
    });
});

describe("the methods HTTP answers itself (http.ts:280-295)", () => {
    test("use, let, unset, reset and invalidate are not sent; an empty use is", () => {
        for (const method of ["let", "unset", "reset", "invalidate"] as const) {
            expect(isLocal(method, [])).toBe(true);
        }
        expect(isLocal("use", ["ns", "db"])).toBe(true);
        expect(isLocal("use", [undefined, undefined])).toBe(false);
        expect(isLocal("query", ["RETURN 1"])).toBe(false);
    });

    test("a local method makes no request", async () => {
        const { fetch, seen } = fakeFetch();
        const answer = await Effect.runPromise(
            make(url, { fetch }).request({ method: "let", params: ["x", 1] }),
        );
        expect(answer).toBeUndefined();
        expect(seen).toHaveLength(0);
    });
});

describe("headers and the session (internal/http.ts:146-170, http.ts:303-319)", () => {
    test("a call carries the formats, the namespace, the database and the token", async () => {
        const { fetch, seen } = fakeFetch();
        await Effect.runPromise(
            make(url, { fetch }).request(
                { method: "query", params: ["SELECT * FROM $x", { y: 2 }] },
                {
                    namespace: Namespace("ns"),
                    database: Database("db"),
                    token: AccessToken(Redacted.make("secret")),
                    variables: { x: "table", y: 1 },
                },
            ),
        );
        const [request] = seen;
        expect(request?.method).toBe("POST");
        expect(request?.url).toBe(url);
        expect(request?.headers).toEqual({
            "content-type": CBOR_MEDIA_TYPE,
            accept: CBOR2_MEDIA_TYPE,
            "surreal-ns": "ns",
            "surreal-db": "db",
            authorization: "Bearer secret",
        });
        // The session's variables go under the call's own.
        expect(request?.body?.params).toEqual(["SELECT * FROM $x", { x: "table", y: 2 }]);
    });

    test("paramsOf keeps a query's options and leaves other methods alone", () => {
        expect(
            paramsOf("query", ["q", undefined, { trace: true }], { variables: { a: 1 } }),
        ).toEqual(["q", { a: 1 }, { trace: true }]);
        expect(paramsOf("signin", [{ user: "root" }], { variables: { a: 1 } })).toEqual([
            { user: "root" },
        ]);
    });
});

describe("format negotiation (http.ts:383-398)", () => {
    test("requests are cbor until an answer comes in cbor.2, and cbor.2 after", async () => {
        const cbor2 = new CborCodec({ version: 2 });
        const { fetch, seen } = fakeFetch(
            (seen) =>
                new Response(frame(cbor2, { id: seen.body?.id, result: 1 }), {
                    status: 200,
                    headers: { "Content-Type": "application/cbor; v=2" },
                }),
        );
        const http = make(url, { fetch });
        await Effect.runPromise(http.request({ method: "ping" }));
        await Effect.runPromise(http.request({ method: "ping" }));
        expect(seen.map((request) => request.headers["content-type"])).toEqual([
            CBOR_MEDIA_TYPE,
            CBOR2_MEDIA_TYPE,
        ]);
    });

    test("the cbor.2 media type is read with any spacing, case or other parameter", () => {
        expect(isCbor2MediaType("application/cbor; v=2")).toBe(true);
        expect(isCbor2MediaType("Application/CBOR;charset=x; V = 2")).toBe(true);
        expect(isCbor2MediaType("application/cbor")).toBe(false);
        expect(isCbor2MediaType("application/cbor; v=20")).toBe(false);
        expect(isCbor2MediaType(null)).toBe(false);
    });
});

describe("what a call fails with", () => {
    const failing = async (answer: () => Response) => {
        const { fetch } = fakeFetch(answer);
        const exit = await Effect.runPromise(
            Effect.exit(make(url, { fetch }).request({ method: "query", params: ["x"] })),
        );
        const found = Exit.findErrorOption(exit);
        return found._tag === "Some" ? found.value : undefined;
    };

    test("a status other than 200 is SurrealHttpError with the body", async () => {
        const error = await failing(() => new Response("bad gateway", { status: 502 }));
        expect(error?._tag).toBe("SurrealHttpError");
        expect(error?._tag === "SurrealHttpError" && error.body).toBe("bad gateway");
    });

    test("the server's error is read by its kind", async () => {
        const error = await failing(
            () =>
                new Response(
                    frame(cbor, {
                        id: 1,
                        error: {
                            code: -32000,
                            kind: "Query",
                            message: "conflict",
                            details: { kind: "TransactionConflict" },
                        },
                    }),
                    { status: 200, headers: { "Content-Type": CBOR_MEDIA_TYPE } },
                ),
        );
        expect(error?._tag).toBe("SurrealQueryError");
        expect(error?._tag === "SurrealQueryError" && error.details).toEqual({
            kind: "TransactionConflict",
        });
    });

    test("an answer that cannot be read is SurrealProtocolError", async () => {
        const error = await failing(
            () => new Response(new Uint8Array([0xff, 0xff]), { status: 200 }),
        );
        expect(error?._tag).toBe("SurrealProtocolError");
    });

    test("a fetch that rejects is SurrealCallTerminatedError: the request may have arrived", async () => {
        const fetch: Fetch = () => Promise.reject(new TypeError("network"));
        const exit = await Effect.runPromise(
            Effect.exit(make(url, { fetch }).request({ method: "query", params: ["x"] })),
        );
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" && found.value._tag).toBe("SurrealCallTerminatedError");
    });
});

describe("decision 20 over HTTP: interruption aborts the fetch", () => {
    test("interrupting a call aborts its signal", async () => {
        let signal: AbortSignal | undefined;
        const fetch: Fetch = (_input, init) => {
            signal = init.signal ?? undefined;
            return new Promise(() => {});
        };
        await Effect.runPromise(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(
                    make(url, { fetch }).request({ method: "ping" }),
                );
                yield* Effect.yieldNow;
                yield* Fiber.interrupt(fiber);
            }),
        );
        expect(signal?.aborted).toBe(true);
    });

    test("a timeout after fetch started is sent: true, and aborts the fetch", async () => {
        let signal: AbortSignal | undefined;
        const fetch: Fetch = (_input, init) => {
            signal = init.signal ?? undefined;
            return new Promise(() => {});
        };
        const exit = await Effect.runPromise(
            Effect.provide(
                Effect.gen(function* () {
                    const fiber = yield* Effect.forkChild(
                        Effect.exit(
                            make(url, { fetch }).request(
                                { method: "ping" },
                                {},
                                { timeout: "5 seconds" },
                            ),
                        ),
                    );
                    yield* Effect.yieldNow;
                    yield* TestClock.adjust("5 seconds");
                    return yield* Fiber.join(fiber);
                }),
                TestClock.layer(),
            ),
        );
        const found = Exit.findErrorOption(exit);
        expect(
            found._tag === "Some" && found.value._tag === "SurrealTimeoutError" && found.value.sent,
        ).toBe(true);
        expect(signal?.aborted).toBe(true);
    });

    test("health asks /health with GET and no credential", async () => {
        const { fetch, seen } = fakeFetch(() => new Response("", { status: 200 }));
        await Effect.runPromise(make(url, { fetch }).health);
        expect(seen[0]?.url).toBe("http://127.0.0.1:8000/health");
        expect(seen[0]?.method).toBe("GET");
        expect(seen[0]?.headers.authorization).toBeUndefined();
    });
});

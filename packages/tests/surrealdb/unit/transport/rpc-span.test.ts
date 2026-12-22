/**
 * Each RPC call a transport carries runs in a span of its own: the 3.0 form of 2.2.2's
 * `applyDiagnostics`. A recording `Tracer` stands in for the program's; it sees one span per call,
 * named for the method, that ends with the call's exit and carries names, never values.
 *
 * That a span's name comes from the list of methods is proved in `typecheck/transport/rpc-span.ts`.
 */
import { describe, expect, test } from "bun:test";
import { Surreal } from "@surrealdb/effect";
import { CborCodec } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { connect as openClient } from "../../../../sdk/src/promise/index.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { connect } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "./clock.ts";
import { fakeServer } from "./fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";
const secret = "a value that must not appear";

/** A tracer that keeps every span it makes. */
const recording = () => {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
        span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
        },
    });
    return { spans, tracer };
};

const rpcSpans = (spans: ReadonlyArray<Tracer.NativeSpan>) =>
    spans.filter((span) => span.name.startsWith("surrealdb.rpc."));

describe("each call a transport carries runs in its own span", () => {
    test("over WebSocket: one client span per call, named for its method, ended with its exit", async () => {
        const server = fakeServer();
        const { spans, tracer } = recording();
        await run(
            Effect.withTracer(
                Effect.gen(function* () {
                    const connection = yield* connect(url, {
                        dial: server.dial,
                        reconnect: Schedule.spaced("1 second"),
                    });
                    const fiber = yield* Effect.forkScoped(
                        connection.request({ method: "query", params: [secret] }),
                    );
                    yield* settle;
                    const [query] = server.pending("query");
                    if (query !== undefined) server.error(query, { code: -32000, message: "no" });
                    yield* Effect.exit(Fiber.join(fiber));
                }),
                tracer,
            ),
        );
        const [span, ...more] = rpcSpans(spans);
        expect(more).toHaveLength(0);
        expect(span?.name).toBe("surrealdb.rpc.query");
        expect(span?.kind).toBe("client");
        expect(Object.fromEntries(span?.attributes ?? [])).toEqual({
            "db.system.name": "surrealdb",
            "rpc.system": "surrealdb",
            "rpc.method": "query",
            "network.protocol.name": "websocket",
        });
        expect(span?.status._tag).toBe("Ended");
        expect(span?.status._tag === "Ended" && Exit.isFailure(span.status.exit)).toBe(true);
        expect(JSON.stringify([...(span?.attributes ?? [])])).not.toContain(secret);
    });

    test("over WebSocket a streamed query has its span too", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.0" });
        const { spans, tracer } = recording();
        await run(
            Effect.withTracer(
                Effect.gen(function* () {
                    const connection = yield* connect(url, { dial: server.dial });
                    const reader = yield* Effect.forkScoped(
                        Stream.runDrain(
                            connection.stream({ method: "query", params: ["RETURN 1"] }),
                        ),
                    );
                    yield* settle;
                    const [query] = server.pending("query_stream");
                    if (query !== undefined) {
                        server.frame(query, { stream: "end", query: 0, batch: 0 });
                    }
                    yield* Effect.exit(Fiber.join(reader));
                }),
                tracer,
            ),
        );
        expect(rpcSpans(spans).map((span) => span.name)).toEqual(["surrealdb.rpc.query"]);
    });

    test("over HTTP: one span per call, and the transport's own version check has none", async () => {
        const codec = new CborCodec({});
        const fetch: Fetch = (_input, init) => {
            const raw = init.body;
            const body =
                raw instanceof ArrayBuffer
                    ? codec.decode<{ readonly id: unknown; readonly method: string }>(
                          new Uint8Array(raw),
                      )
                    : { id: 0, method: "unknown" };
            const result = body.method === "version" ? "surrealdb-2.2.2" : [1];
            return Promise.resolve(
                new Response(exactBuffer(codec.encode({ id: body.id, result })), {
                    status: 200,
                    headers: { "Content-Type": CBOR_MEDIA_TYPE },
                }),
            );
        };
        const { spans, tracer } = recording();
        await run(
            Effect.withTracer(
                Effect.gen(function* () {
                    const transport = Context.get(
                        yield* Layer.build(HttpTransport.layer("http://127.0.0.1:8000", { fetch })),
                        SurrealTransport,
                    );
                    yield* transport.ready ?? Effect.void;
                    yield* transport.request({ method: "ping", params: [] });
                    yield* transport.request({ method: "query", params: [secret] });
                }),
                tracer,
            ),
        );
        const traced = rpcSpans(spans);
        expect(traced.map((span) => span.name)).toEqual([
            "surrealdb.rpc.ping",
            "surrealdb.rpc.query",
        ]);
        expect(
            traced.every((span) => span.attributes.get("network.protocol.name") === "http"),
        ).toBe(true);
        expect(traced.every((span) => span.status._tag === "Ended")).toBe(true);
    });

    test("a client span encloses the timed HTTP RPC on both entries", async () => {
        const codec = new CborCodec({});
        for (const entry of ["effect", "promise"]) {
            const { spans, tracer } = recording();
            const fetch: Fetch = (_input, init) => {
                const raw = init.body;
                if (!(raw instanceof ArrayBuffer))
                    return Promise.reject(new Error("expected CBOR"));
                const body = codec.decode<{ readonly id: unknown; readonly method: string }>(
                    new Uint8Array(raw),
                );
                const result =
                    body.method === "version"
                        ? "surrealdb-3.3.5"
                        : [{ status: "OK", time: "1ms", result: "answer-text" }];
                return Promise.resolve(
                    new Response(exactBuffer(codec.encode({ id: body.id, result })), {
                        headers: { "Content-Type": CBOR_MEDIA_TYPE },
                    }),
                );
            };
            const layer = Surreal.layer().pipe(
                Layer.provide(HttpTransport.layer("http://127.0.0.1:8000/rpc", { fetch })),
                Layer.merge(Layer.succeed(Tracer.Tracer, tracer)),
            );
            const text = "RETURN $value";
            const options = { bindings: { value: secret } };
            if (entry === "promise") {
                await using db = await openClient(layer);
                expect(await db.query(text, options.bindings)).toEqual(["answer-text"]);
            } else {
                const query = Effect.flatMap(Surreal, (db) => db.query(text, options));
                expect(await Effect.runPromise(Effect.provide(query, layer))).toEqual([
                    "answer-text",
                ]);
            }
            const calls = spans.filter((span) => span.name === "surrealdb.query");
            expect(calls).toHaveLength(1);
            const rpcs = rpcSpans(spans);
            expect(rpcs).toHaveLength(1);
            const [call] = calls;
            const [rpc] = rpcs;
            if (!call || !rpc) return;
            expect(rpc.name).toBe("surrealdb.rpc.query");
            expect(rpc.traceId).toBe(call.traceId);
            expect(rpc.parent._tag === "Some" && rpc.parent.value.spanId).toBe(call.spanId);
            expect(call.status._tag).toBe("Ended");
            expect(rpc.status._tag).toBe("Ended");
            if (call.status._tag !== "Ended" || rpc.status._tag !== "Ended") return;
            expect(call.status.startTime <= rpc.status.startTime).toBe(true);
            expect(rpc.status.startTime <= rpc.status.endTime).toBe(true);
            expect(rpc.status.endTime <= call.status.endTime).toBe(true);
            for (const span of [call, rpc]) {
                const recorded = JSON.stringify([span.name, ...span.attributes]);
                for (const value of [text, secret, "answer-text", "127.0.0.1"])
                    expect(recorded).not.toContain(value);
            }
        }
    });
});

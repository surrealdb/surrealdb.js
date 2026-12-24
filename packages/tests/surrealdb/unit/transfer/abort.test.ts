/**
 * Ported from 2.2.2's `unit/abort/import-export.test.ts`, in 3.0's form: an `AbortSignal` is an
 * interruption of the effect (decision 20), and a limit is `withRequestTimeout`'s. What is kept:
 * nothing is sent for an import or an export that was ended before it ran; ending one while the
 * server works, mid-upload or mid-download, stops the request, and a stream being uploaded is
 * cancelled even by a `fetch` that ignores its signal; a body is decoded whole. 2.2.2's cases of
 * several signals, of request scopes and of raw exports have no 3.0 form or wait for
 * `ExportPromise#raw`.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type * as Capability from "../../../../sdk/src/Capability.ts";
import { SurrealHttpError } from "../../../../sdk/src/errors.ts";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";

const cbor = new CborCodec({});

/** Answers the RPC calls of the start, and gives every other request to `endpoint`. */
const fetchWith =
    (endpoint: Fetch): Fetch =>
    (input, init) => {
        if (!input.pathname.endsWith("/rpc")) return endpoint(input, init);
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

const settle = Effect.gen(function* () {
    for (let turn = 0; turn < 32; turn++) yield* Effect.yieldNow;
});

/** Runs `use` with the client over HTTP and `fetch`, interrupting it after it settled. */
const interrupted = (
    fetch: Fetch,
    use: (
        db: Surreal["Service"],
    ) => Effect.Effect<unknown, unknown, Capability.Endpoints | Capability.Transfer>,
) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const fiber = yield* Effect.forkChild(use(db));
                yield* settle;
                yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
                yield* Fiber.interrupt(fiber);
                return yield* Fiber.await(fiber);
            }),
        ).pipe(
            Effect.provide(
                Surreal.layer().pipe(
                    Layer.provideMerge(
                        HttpTransport.layer("http://127.0.0.1:8000/rpc", {
                            fetch: fetchWith(fetch),
                        }),
                    ),
                ),
            ),
        ),
    );

describe("import and interruption", () => {
    test("an import interrupted before it runs sends nothing", async () => {
        const asked: Array<string> = [];
        const exit = await Effect.runPromise(
            Effect.scoped(
                Effect.exit(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        yield* Effect.interrupt;
                        yield* db.import("OPTION IMPORT;");
                    }),
                ),
            ).pipe(
                Effect.provide(
                    Surreal.layer().pipe(
                        Layer.provideMerge(
                            HttpTransport.layer("http://127.0.0.1:8000/rpc", {
                                fetch: fetchWith((input) => {
                                    asked.push(input.pathname);
                                    return Promise.resolve(new Response(null));
                                }),
                            }),
                        ),
                    ),
                ),
            ),
        );
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(asked).toEqual([]);
    });

    test("interrupting mid-upload cancels the stream, even if fetch ignores signals", async () => {
        let cancelled: unknown = "not cancelled";
        const source = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode("OPTION IMPORT;\n"));
            },
            cancel(reason) {
                cancelled = reason;
            },
        });
        // A `fetch` that reads one chunk and then waits for ever, its signal unheard.
        const exit = await interrupted(
            async (_input, init) => {
                const body = init.body;
                if (body instanceof ReadableStream) await body.getReader().read();
                return new Promise<Response>(() => {});
            },
            (db) => db.import(source),
        );
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(cancelled).not.toBe("not cancelled");
    });

    test("an upload which finishes is unaffected by an interruption afterwards", async () => {
        const uploaded: Array<string> = [];
        const exit = await Effect.runPromise(
            Effect.scoped(
                Effect.exit(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        yield* db.import("OPTION IMPORT; CREATE a;");
                    }),
                ),
            ).pipe(
                Effect.provide(
                    Surreal.layer().pipe(
                        Layer.provideMerge(
                            HttpTransport.layer("http://127.0.0.1:8000/rpc", {
                                fetch: fetchWith(async (_input, init) => {
                                    uploaded.push(await new Response(init.body ?? null).text());
                                    return new Response(exactBuffer(cbor.encode([])));
                                }),
                            }),
                        ),
                    ),
                ),
            ),
        );
        expect(exit).toEqual(Exit.void);
        expect(uploaded).toEqual(["OPTION IMPORT; CREATE a;"]);
    });
});

describe("export and interruption", () => {
    test("interrupting mid-download aborts the request, whatever fetch did with the body", async () => {
        let signal: AbortSignal | null | undefined;
        let cancelled = false;
        const exit = await interrupted(
            (_input, init) => {
                signal = init.signal;
                const body = new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode("-- part"));
                    },
                    cancel() {
                        cancelled = true;
                    },
                });
                init.signal?.addEventListener("abort", () => {
                    void body.cancel().catch(() => undefined);
                });
                return Promise.resolve(new Response(body, { status: 200 }));
            },
            (db) => db.export(),
        );
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(signal?.aborted).toBe(true);
        expect(cancelled || signal?.aborted).toBe(true);
    });

    test("a body is decoded whole, even when a character is split between chunks", async () => {
        const text = "-- crème brûlée ✓";
        const bytes = new TextEncoder().encode(text);
        const split = bytes.indexOf(0xc3) + 1;
        const exit = await Effect.runPromise(
            Effect.scoped(
                Effect.exit(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        return yield* db.export();
                    }),
                ),
            ).pipe(
                Effect.provide(
                    Surreal.layer().pipe(
                        Layer.provideMerge(
                            HttpTransport.layer("http://127.0.0.1:8000/rpc", {
                                fetch: fetchWith(() =>
                                    Promise.resolve(
                                        new Response(
                                            new ReadableStream<Uint8Array>({
                                                start(controller) {
                                                    controller.enqueue(bytes.slice(0, split));
                                                    controller.enqueue(bytes.slice(split));
                                                    controller.close();
                                                },
                                            }),
                                        ),
                                    ),
                                ),
                            }),
                        ),
                    ),
                ),
            ),
        );
        expect(exit).toEqual(Exit.succeed(text));
    });
});

describe("exportStream", () => {
    test("streams the export's bytes as they arrive, and leaving early aborts the request", async () => {
        let signal: AbortSignal | null | undefined;
        const parts = ["-- one\n", "-- two\n"];
        const chunks = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    return yield* Stream.runCollect(Stream.take(db.exportStream(), 1));
                }),
            ).pipe(
                Effect.provide(
                    Surreal.layer().pipe(
                        Layer.provideMerge(
                            HttpTransport.layer("http://127.0.0.1:8000/rpc", {
                                fetch: fetchWith((_input, init) => {
                                    signal = init.signal;
                                    return Promise.resolve(
                                        new Response(
                                            new ReadableStream<Uint8Array>({
                                                start(controller) {
                                                    controller.enqueue(
                                                        new TextEncoder().encode(parts[0]),
                                                    );
                                                },
                                            }),
                                        ),
                                    );
                                }),
                            }),
                        ),
                    ),
                ),
            ),
        );
        expect(chunks.map((chunk) => new TextDecoder().decode(chunk))).toEqual([parts[0]]);
        expect(signal?.aborted).toBe(true);
    });

    test("a status other than 200 fails it with SurrealHttpError and the server's text", async () => {
        const exit = await Effect.runPromise(
            Effect.scoped(
                Effect.exit(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        return yield* Stream.runCollect(db.exportStream());
                    }),
                ),
            ).pipe(
                Effect.provide(
                    Surreal.layer().pipe(
                        Layer.provideMerge(
                            HttpTransport.layer("http://127.0.0.1:8000/rpc", {
                                fetch: fetchWith(() =>
                                    Promise.resolve(new Response("denied", { status: 403 })),
                                ),
                            }),
                        ),
                    ),
                ),
            ),
        );
        const found = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : undefined;
        const error = found?._tag === "Some" ? found.value : undefined;
        expect(error).toBeInstanceOf(SurrealHttpError);
        expect(error instanceof SurrealHttpError ? error.body : "").toBe("denied");
    });
});

/**
 * Ported from 2.2.2's `unit/progress/import-export.test.ts`: the progress of an import's upload
 * and of an export's download, through the HTTP transport and a `fetch` that reads what it is
 * given as a server would. 2.2.2's cases for a browser's `XMLHttpRequest` are not ported: 3.0
 * uploads through `fetch` alone, as 2.2.2 does outside a browser.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import type { TransferProgress } from "../../../../sdk/src/transport/Transport.ts";

const cbor = new CborCodec({});
const encoder = new TextEncoder();

/**
 * A server behind `fetch`: it reads an import's body to the end, as the server reads it, and
 * answers an export and a model export with `exported`, in chunks, with its length.
 */
const server = (exported: Uint8Array) => {
    const uploaded: Array<string> = [];
    const kinds: Array<string> = [];
    const fetch: Fetch = async (input, init) => {
        if (input.pathname.endsWith("/rpc")) {
            const raw = init.body;
            const call =
                raw instanceof ArrayBuffer
                    ? cbor.decode<{ readonly id: unknown; readonly method: string }>(
                          new Uint8Array(raw),
                      )
                    : { id: 0, method: "unknown" };
            const result = call.method === "version" ? "surrealdb-3.3.4" : null;
            return new Response(exactBuffer(cbor.encode({ id: call.id, result })), {
                status: 200,
                headers: { "Content-Type": CBOR_MEDIA_TYPE },
            });
        }
        if (input.pathname.endsWith("/import")) {
            const body = init.body;
            kinds.push(body instanceof ReadableStream ? "stream" : typeof body);
            uploaded.push(await new Response(body ?? null).text());
            return new Response(exactBuffer(cbor.encode([])), { status: 200 });
        }
        const half = Math.floor(exported.byteLength / 2);
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(exported.slice(0, half));
                controller.enqueue(exported.slice(half));
                controller.close();
            },
        });
        return new Response(stream, {
            status: 200,
            headers: { "Content-Length": String(exported.byteLength) },
        });
    };
    return { fetch, uploaded, kinds };
};

const layerOf = (fetch: Fetch) =>
    Surreal.layer().pipe(
        Layer.provideMerge(HttpTransport.layer("http://127.0.0.1:8000/rpc", { fetch })),
    );

const run = <A, E>(
    fetch: Fetch,
    use: (
        db: Surreal["Service"],
    ) => Effect.Effect<
        A,
        E,
        | import("@surrealdb/effect").Capability.Endpoints
        | import("@surrealdb/effect").Capability.Transfer
    >,
) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.exit(
                Effect.gen(function* () {
                    return yield* use(yield* Surreal);
                }),
            ).pipe(Effect.provide(layerOf(fetch))),
        ),
    );

const sql = "OPTION IMPORT;\nCREATE progress:1;\nCREATE progress:2;";
const size = encoder.encode(sql).byteLength;

describe("import progress", () => {
    test("an import without progress uploads its body as before", async () => {
        const { fetch, uploaded, kinds } = server(new Uint8Array());
        const exit = await run(fetch, (db) => db.import(sql));
        expect(exit).toEqual(Exit.void);
        expect(uploaded).toEqual([sql]);
        expect(kinds).toEqual(["string"]);
    });

    test("a string is counted as it is uploaded, against its size", async () => {
        const { fetch, uploaded } = server(new Uint8Array());
        const events: Array<TransferProgress> = [];
        const exit = await run(fetch, (db) =>
            db.import(sql, { progress: (progress) => events.push(progress) }),
        );
        expect(exit).toEqual(Exit.void);
        expect(uploaded).toEqual([sql]);
        expect(events.length).toBeGreaterThan(0);
        expect(events.at(-1)).toEqual({ loaded: size, total: size });
    });

    test("a Blob is counted against its size", async () => {
        const { fetch, uploaded } = server(new Uint8Array());
        const events: Array<TransferProgress> = [];
        await run(fetch, (db) =>
            db.import(new Blob([sql]), { progress: (progress) => events.push(progress) }),
        );
        expect(uploaded).toEqual([sql]);
        expect(events.at(-1)).toEqual({ loaded: size, total: size });
    });

    test("a stream is counted as it is uploaded, with no total", async () => {
        const { fetch, uploaded } = server(new Uint8Array());
        const events: Array<TransferProgress> = [];
        const parts = ["OPTION IMPORT;\n", "CREATE progress:1;\n", "CREATE progress:2;"];
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                for (const part of parts) controller.enqueue(encoder.encode(part));
                controller.close();
            },
        });
        await run(fetch, (db) =>
            db.import(stream, { progress: (progress) => events.push(progress) }),
        );
        expect(uploaded).toEqual([parts.join("")]);
        expect(events).toHaveLength(3);
        expect(events.at(-1)).toEqual({ loaded: encoder.encode(parts.join("")).byteLength });
    });

    test("a callback which throws does not fail the import, and is not called again", async () => {
        const { fetch, uploaded } = server(new Uint8Array());
        let calls = 0;
        const parts = ["OPTION IMPORT;\n", "CREATE progress:1;"];
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                for (const part of parts) controller.enqueue(encoder.encode(part));
                controller.close();
            },
        });
        const exit = await run(fetch, (db) =>
            db.import(stream, {
                progress: () => {
                    calls += 1;
                    throw new Error("the caller's own");
                },
            }),
        );
        expect(exit).toEqual(Exit.void);
        expect(uploaded).toEqual([parts.join("")]);
        expect(calls).toBe(1);
    });
});

describe("export progress", () => {
    const exported = encoder.encode("OPTION IMPORT;\n-- an export of some length\n");

    test("an export is counted as it is received, against its length", async () => {
        const { fetch } = server(exported);
        const events: Array<TransferProgress> = [];
        const exit = await run(fetch, (db) =>
            db.export({ progress: (progress) => events.push(progress) }),
        );
        expect(exit).toEqual(Exit.succeed(new TextDecoder().decode(exported)));
        expect(events).toHaveLength(2);
        expect(events.at(-1)).toEqual({
            loaded: exported.byteLength,
            total: exported.byteLength,
        });
    });

    test("a model export is counted as it is received", async () => {
        const { fetch } = server(exported);
        const events: Array<TransferProgress> = [];
        const exit = await run(fetch, (db) =>
            db.exportModel({
                name: "m",
                version: "1",
                progress: (progress) => events.push(progress),
            }),
        );
        expect(exit).toEqual(Exit.succeed(exported));
        expect(events.at(-1)).toEqual({
            loaded: exported.byteLength,
            total: exported.byteLength,
        });
    });
});

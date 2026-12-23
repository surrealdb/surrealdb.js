/**
 * Review finding F17, through the facade: over HTTP, `close()` with no `timeout` resolves while
 * a call is stalled in flight, and the call rejects with `SurrealCallTerminatedError`. The fix is
 * the transport's (F11); this proves the facade waits on what the transport now settles. The
 * server is a `fetch` that answers the version check and never answers anything else.
 */
import { describe, expect, test } from "bun:test";
import * as Core from "@surrealdb/effect";
import { CborCodec } from "@surrealdb/sqon";
import * as Layer from "effect/Layer";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import * as Facade from "../../../../sdk/src/promise/index.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";

const cbor = new CborCodec({});

describe("F17: closing over HTTP settles a stalled call", () => {
    test("close() resolves, and the stalled call rejects with SurrealCallTerminatedError", async () => {
        let aborted = 0;
        let queried = 0;
        const fetch: Fetch = (_input, init) => {
            const raw = init.body;
            const body =
                raw instanceof ArrayBuffer
                    ? cbor.decode<{ readonly id: unknown; readonly method: string }>(
                          new Uint8Array(raw),
                      )
                    : { id: 0, method: "unknown" };
            if (body.method === "version") {
                return Promise.resolve(
                    new Response(
                        exactBuffer(cbor.encode({ id: body.id, result: "surrealdb-3.3.4" })),
                        { status: 200, headers: { "Content-Type": CBOR_MEDIA_TYPE } },
                    ),
                );
            }
            queried += 1;
            return new Promise<Response>((_resolve, reject) => {
                init.signal?.addEventListener("abort", () => {
                    aborted += 1;
                    reject(new Error("aborted"));
                });
            });
        };
        const layer = Core.Surreal.layer().pipe(
            Layer.provide(HttpTransport.layer("http://127.0.0.1:8000/rpc", { fetch })),
        );
        const db = await Facade.SurrealClient.connect(layer);
        const stalled = db.query("SLEEP 1h").then(
            () => "resolved",
            (error: unknown) => error,
        );
        // Let the call reach fetch.
        while (queried === 0) await new Promise<void>((resolve) => setTimeout(resolve, 1));
        await db.close();
        const outcome = await stalled;
        expect(outcome).toBeInstanceOf(Core.SurrealCallTerminatedError);
        expect(aborted).toBe(1);
    });
});

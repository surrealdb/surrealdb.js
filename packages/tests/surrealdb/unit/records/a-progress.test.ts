/**
 * `TransferProgress` of 2.2.2: `total` when it is known. An import of bytes is counted against
 * their length, as text and a `Blob` are against their size.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import type { TransferProgress } from "../../../../sdk/src/transport/Transport.ts";

const cbor = new CborCodec({});

/** A server that reports its version and reads an import's body to the end. */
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
    await new Response(init.body ?? null).arrayBuffer();
    return new Response(exactBuffer(cbor.encode([])), { status: 200 });
};

describe("import progress", () => {
    test("bytes are counted against their length", async () => {
        const bytes = new TextEncoder().encode("OPTION IMPORT;\nCREATE progress:1;");
        const events: Array<TransferProgress> = [];
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.import(bytes, { progress: (progress) => events.push(progress) });
                }),
            ).pipe(
                Effect.provide(
                    Surreal.layer().pipe(
                        Layer.provideMerge(
                            HttpTransport.layer("http://127.0.0.1:8000/rpc", { fetch }),
                        ),
                    ),
                ),
            ),
        );
        expect(events.at(-1)).toEqual({ loaded: bytes.byteLength, total: bytes.byteLength });
    });
});

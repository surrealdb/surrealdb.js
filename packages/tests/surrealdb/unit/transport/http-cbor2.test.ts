/**
 * Ported from 2.x `unit/cbor2.test.ts`, "cbor.2 over HTTP": the HTTP transport asks for
 * `cbor.2`, and writes it once an answer came in it, so a sized number keeps its kind; with a
 * server that answers in plain `cbor` it stays on plain `cbor`, and a sized number is widened;
 * and given a `cbor` codec without a `cbor.2` one it never asks for `cbor.2`. 2.2.2 took the
 * codecs as `DriverOptions.codecs`; 3.0 takes them as the transport's `codecs` (decision 15).
 *
 * 2.x's cases of the same file over WebSocket are proved where 3.0 has them: the offers, in
 * `unit/transport/socket.test.ts`, "shaped alone, then cbor.2 and cbor, then cbor" (with and
 * without a `cbor.2` codec) and "each offer that fails is let go of before the next is made, and
 * the ladder learns"; and what a server's pick carries, against the server, in
 * `integration/codec/cbor2.test.ts`.
 */

import { describe, expect, test } from "bun:test";
import { CborCodec, U8 } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE, CBOR2_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { type Fetch, make } from "../../../../sdk/src/transport/Http.ts";
import { hexOf } from "../../runtime/suites/bytes.ts";

const url = "http://127.0.0.1:8000/rpc";
const cbor = new CborCodec({});
const cbor2 = new CborCodec({ version: 2 });

const hex = (bytes: Uint8Array) => hexOf(bytes);

interface Seen {
    readonly contentType: string | undefined;
    readonly accept: string | undefined;
    readonly body: Uint8Array;
}

/** A server which answers in cbor.2 when asked to and it `speaks` it; a query answers `$v`. */
const server = (speaks: boolean) => {
    const seen: Array<Seen> = [];
    const fetch: Fetch = (_input, init) => {
        const headers = new Headers(init.headers);
        const raw = init.body;
        const body = raw instanceof ArrayBuffer ? new Uint8Array(raw) : new Uint8Array();
        const v2In = /v=2/.test(headers.get("content-type") ?? "");
        const v2Out = speaks && /v=2/.test(headers.get("accept") ?? "");
        seen.push({
            contentType: headers.get("content-type") ?? undefined,
            accept: headers.get("accept") ?? undefined,
            body,
        });
        const request = (v2In ? cbor2 : cbor).decode<{
            readonly id: unknown;
            readonly method: string;
            readonly params?: ReadonlyArray<unknown>;
        }>(body);
        const vars: unknown = request.params?.[1];
        const v = typeof vars === "object" && vars !== null ? Reflect.get(vars, "v") : undefined;
        const result =
            request.method === "version"
                ? "surrealdb-4.0.0"
                : request.method === "query"
                  ? [{ status: "OK", time: "1ms", result: v }]
                  : null;
        return Promise.resolve(
            new Response(exactBuffer((v2Out ? cbor2 : cbor).encode({ id: request.id, result })), {
                status: 200,
                headers: { "Content-Type": v2Out ? CBOR2_MEDIA_TYPE : CBOR_MEDIA_TYPE },
            }),
        );
    };
    return { fetch, seen };
};

/** `version`, as connecting asks it, then `RETURN $v` with a sized number; its one result. */
const askThenQuery = (http: ReturnType<typeof make>) =>
    Effect.runPromise(
        Effect.andThen(
            http.request({ method: "version" }),
            Effect.map(
                http.request({ method: "query", params: ["RETURN $v", { v: new U8(5) }] }),
                (answer) =>
                    Array.isArray(answer) && typeof answer[0] === "object" && answer[0] !== null
                        ? Reflect.get(answer[0], "result")
                        : undefined,
            ),
        ),
    );

describe("cbor.2 over HTTP", () => {
    test("asks for cbor.2, and sends it once the server has answered in it", async () => {
        const { fetch, seen } = server(true);
        const result = await askThenQuery(make(url, { fetch }));
        // The version request on connecting is the first, in plain cbor
        expect(seen[0]?.contentType).toBe(CBOR_MEDIA_TYPE);
        expect(seen[0]?.accept).toBe(CBOR2_MEDIA_TYPE);
        const last = seen.at(-1);
        expect(last?.contentType).toBe(CBOR2_MEDIA_TYPE);
        expect(hex(last?.body ?? new Uint8Array())).toContain("d8b505");
        expect(result).toBeInstanceOf(U8);
    });

    test("stays on plain cbor with a server which answers in it", async () => {
        const { fetch, seen } = server(false);
        const result = await askThenQuery(make(url, { fetch }));
        const last = seen.at(-1);
        expect(last?.contentType).toBe(CBOR_MEDIA_TYPE);
        expect(hex(last?.body ?? new Uint8Array())).not.toContain("d8b5");
        expect(result).toBe(5);
    });

    test("does not ask for cbor.2 when a custom cbor codec is given without a cbor.2 one", async () => {
        const { fetch, seen } = server(true);
        await askThenQuery(make(url, { fetch, codecs: { cbor: new CborCodec({}) } }));
        expect(seen.length).toBeGreaterThan(0);
        expect(seen.every((request) => request.accept === CBOR_MEDIA_TYPE)).toBe(true);
    });
});

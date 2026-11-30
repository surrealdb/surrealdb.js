/**
 * Every request to an endpoint, of both forms, is sent with `redirect: "manual"`: a redirect is
 * the server's answer, and the session's token and the request's body are never sent on to its
 * `location`, as 2.2.2's `fetchSurreal` sent every request that carried a token
 * (`internal/http.ts:259`). A `fetch` stands in for the server.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import type { EndpointRequest } from "../../../../sdk/src/transport/Transport.ts";
import { run } from "../transport/clock.ts";

const cbor = new CborCodec({});

/** A server that answers every endpoint with a 307, and records the `redirect` it was given. */
const movedServer = () => {
    const redirects: Array<RequestRedirect | undefined> = [];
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
        redirects.push(init.redirect);
        return Promise.resolve(
            new Response("moved", { status: 307, headers: { location: "/elsewhere" } }),
        );
    };
    return { fetch, redirects };
};

const exporting: EndpointRequest = {
    method: "POST",
    path: "/export",
    headers: { Accept: "application/octet-stream" },
    body: "{}",
    recheck: () => undefined,
};

describe("an endpoint's redirect, over HTTP", () => {
    test("a request is sent with manual redirects, and the 307 is its answer", async () => {
        const { fetch, redirects } = movedServer();
        const answer = await run(
            Effect.gen(function* () {
                const built = yield* Layer.build(HttpTransport.layer("http://h:8000", { fetch }));
                return yield* Context.get(built, Capability.Endpoints).request(exporting);
            }),
        );
        expect(answer.status).toBe(307);
        expect(redirects).toEqual(["manual"]);
    });

    test("a streamed request is sent with manual redirects, and the 307 fails it", async () => {
        const { fetch, redirects } = movedServer();
        const failure = await run(
            Effect.gen(function* () {
                const built = yield* Layer.build(HttpTransport.layer("http://h:8000", { fetch }));
                return yield* Effect.flip(
                    Stream.runDrain(Context.get(built, Capability.Endpoints).stream(exporting)),
                );
            }),
        );
        expect(failure).toMatchObject({ _tag: "SurrealHttpError", status: 307 });
        expect(redirects).toEqual(["manual"]);
    });
});

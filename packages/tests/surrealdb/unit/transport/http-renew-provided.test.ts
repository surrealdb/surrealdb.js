/**
 * A 401 renewal over HTTP when the session's provider gives a token or no authentication, 2.2.2's
 * `ProvidedAuth`: a token is installed as it is, with no sign-in, and the refused call is sent
 * once more with it; no authentication renews nothing, and the refused call is not sent again.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { AccessToken } from "../../../../sdk/src/Brand.ts";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import {
    type CredentialsProvider,
    SurrealTransport,
} from "../../../../sdk/src/transport/Transport.ts";
import { run } from "./clock.ts";

const cbor = new CborCodec({});

/** A server that issues `stale` to a sign-in and accepts only the token `fresh`. */
const server = () => {
    const seen: Array<readonly [string, string | undefined]> = [];
    const fetch: Fetch = (_input, init) => {
        const raw = init.body;
        const body =
            raw instanceof ArrayBuffer
                ? cbor.decode<{ readonly id: unknown; readonly method: string }>(
                      new Uint8Array(raw),
                  )
                : { id: 0, method: "unknown" };
        const bearer =
            new Headers(init.headers).get("Authorization")?.replace(/^Bearer /, "") ?? undefined;
        seen.push([body.method, bearer]);
        const answer = (result: unknown) =>
            Promise.resolve(
                new Response(exactBuffer(cbor.encode({ id: body.id, result })), {
                    status: 200,
                    headers: { "Content-Type": CBOR_MEDIA_TYPE },
                }),
            );
        if (body.method === "version") return answer("surrealdb-2.2.2");
        if (body.method === "signin") return answer("stale");
        return bearer === "fresh"
            ? answer([{ status: "OK", result: 1 }])
            : Promise.resolve(new Response("token expired", { status: 401 }));
    };
    return { fetch, seen };
};

const queryWith = (fetch: Fetch, provider: CredentialsProvider) =>
    run(
        Effect.gen(function* () {
            const transport = Context.get(
                yield* Layer.build(HttpTransport.layer("http://127.0.0.1:8000/rpc", { fetch })),
                SurrealTransport,
            );
            yield* transport.ready ?? Effect.void;
            yield* transport.request({ method: "signin", params: [{ user: "u", pass: "p" }] });
            yield* transport.credentials?.(undefined, provider) ?? Effect.void;
            return yield* Effect.exit(transport.request({ method: "query", params: ["RETURN 1"] }));
        }),
    );

describe("a 401 renewal with what the provider gives", () => {
    test("a token is installed with no sign-in, and the refused call is sent once with it", async () => {
        const { fetch, seen } = server();
        const exit = await queryWith(fetch, Effect.succeed(AccessToken(Redacted.make("fresh"))));
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(seen.filter(([method]) => method !== "version")).toEqual([
            ["signin", undefined],
            ["query", "stale"],
            ["query", "fresh"],
        ]);
    });

    test("no authentication renews nothing: the call fails with the 401, sent once", async () => {
        const { fetch, seen } = server();
        const exit = await queryWith(fetch, Effect.succeed(undefined));
        expect(Exit.isFailure(exit)).toBe(true);
        expect(seen.filter(([method]) => method === "query")).toEqual([["query", "stale"]]);
    });
});

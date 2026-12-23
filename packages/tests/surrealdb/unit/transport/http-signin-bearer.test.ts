/**
 * A call that authenticates a session (`signin`, `signup`, `authenticate`, `refresh`) carries its
 * own credential, so it is sent without the session's bearer token: an expired token does not
 * make the server refuse it with 401, and the caller recovers from an expired session directly.
 */
import { describe, expect, test } from "bun:test";
import { AccessToken, Surreal } from "@surrealdb/effect";
import { CborCodec } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { run } from "./clock.ts";

const url = "http://127.0.0.1:8000/rpc";
const cbor = new CborCodec({});

interface Seen {
    readonly method: string;
    readonly bearer: string | undefined;
}

/**
 * Refuses with 401 every request whose bearer is `expired`, as a server does before it reads the
 * call. The first sign-in answers `expired`, each later one `bob`.
 */
const server = (refusal?: object) => {
    const seen: Array<Seen> = [];
    let signins = 0;
    const fetch: Fetch = (_input, init) => {
        const bearer = new Headers(init.headers).get("Authorization")?.replace(/^Bearer /, "");
        const raw = init.body;
        const body =
            raw instanceof ArrayBuffer
                ? cbor.decode<{ readonly id: unknown; readonly method: string }>(
                      new Uint8Array(raw),
                  )
                : { id: 0, method: "unknown" };
        seen.push({ method: body.method, bearer });
        if (bearer === "expired") {
            return Promise.resolve(new Response("token expired", { status: 401 }));
        }
        const answer = (result: unknown) =>
            Promise.resolve(
                new Response(
                    exactBuffer(
                        cbor.encode(
                            body.method === "authenticate" && refusal
                                ? { id: body.id, error: refusal }
                                : { id: body.id, result },
                        ),
                    ),
                    {
                        status: 200,
                        headers: { "Content-Type": CBOR_MEDIA_TYPE },
                    },
                ),
            );
        switch (body.method) {
            case "version":
                return answer("surrealdb-3.3.4");
            case "signin":
            case "signup":
                signins += 1;
                return answer(signins === 1 ? "expired" : "bob");
            case "refresh":
                return answer({ access: "bob", refresh: "next" });
            case "authenticate":
                return answer(null);
            default:
                return answer([{ status: "OK", result: bearer ?? null }]);
        }
    };
    return { fetch, seen };
};

const methods = [
    ["signin", [{ user: "bob", pass: "bob" }]],
    ["signup", [{ ac: "user", ns: "n", db: "d" }]],
    ["authenticate", ["bob"]],
    ["refresh", [{ access: "expired", refresh: "first" }]],
] as const;

describe("a call that authenticates, after the session's token expired", () => {
    for (const [method, params] of methods) {
        test(`${method} is sent without the expired bearer, and the session recovers`, async () => {
            const { fetch, seen } = server();
            const outcome = await run(
                Effect.gen(function* () {
                    const transport = Context.get(
                        yield* Layer.build(HttpTransport.layer(url, { fetch })),
                        SurrealTransport,
                    );
                    yield* transport.ready ?? Effect.void;
                    yield* transport.request({
                        method: "signin",
                        params: [{ user: "alice", pass: "alice" }],
                    });
                    const signed = yield* Effect.exit(transport.request({ method, params }));
                    const after = yield* transport.request({
                        method: "query",
                        params: ["RETURN 1"],
                    });
                    return { signed, after };
                }),
            );
            expect(Exit.isSuccess(outcome.signed)).toBe(true);
            expect(seen.filter((each) => each.method === method).at(-1)?.bearer).toBe(undefined);
            expect(outcome.after).toEqual([{ status: "OK", result: "bob" }]);
        });
    }
});

test("HTTP authentication preserves a structured refusal and its cause", async () => {
    const error = {
        code: -32000,
        kind: "NotAllowed",
        message: "refused",
        details: { kind: "Auth", details: { kind: "TokenExpired" } },
        cause: { kind: "Internal", message: "origin" },
    };
    const { fetch } = server(error);
    const layer = Surreal.layerHttp(url, { transport: { fetch } });
    const token = AccessToken(Redacted.make("synthetic"));
    const failure = await run(
        Effect.provide(
            Surreal.use((db) => Effect.flip(db.authenticate(token))),
            layer,
        ),
    );
    expect(failure).toMatchObject({ _tag: "SurrealAuthenticationError", serverError: error });
});

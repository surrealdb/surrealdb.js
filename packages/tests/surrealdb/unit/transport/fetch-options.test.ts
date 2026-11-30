/**
 * 2.2.2's `FetchOptions` were the `RequestInit` fields a caller could set on each HTTP request:
 * `cache`, `credentials`, `integrity`, `keepalive`, `mode`, `priority`, `redirect`, `referrer`,
 * `referrerPolicy` and `window`. In 3.0 the caller's own `fetch`, given to the HTTP transport,
 * sets them on the request it is given. A type shows only that such a `fetch` is accepted; this
 * shows that the transport sends every request through it, with what it set: a call, a sign-in,
 * the sign-in and the call sent again after a 401, and the health check.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import {
    type CredentialsProvider,
    SurrealTransport,
} from "../../../../sdk/src/transport/Transport.ts";
import { run } from "./clock.ts";

const url = "http://127.0.0.1:8000/rpc";
const cbor = new CborCodec({});

/** What the caller's `fetch` sets on every request: each field of 2.2.2's `FetchOptions`. */
const fields = {
    cache: "no-store",
    credentials: "include",
    integrity: "sha256-abc",
    keepalive: true,
    mode: "cors",
    priority: "high",
    redirect: "error",
    referrer: "https://app.example/",
    referrerPolicy: "no-referrer",
    window: null,
} as const;

type Field = keyof typeof fields;
const names = Object.keys(fields).filter((name): name is Field => name in fields);

interface Seen {
    readonly request: string;
    readonly fields: Partial<Record<Field, unknown>>;
}

/**
 * A server over `fetch` that records, for each request, what it is and the `FetchOptions` fields
 * it came with. It accepts only the token `fresh`: the first sign-in is given `stale`, so the first
 * call is refused with 401 and the transport signs in again.
 */
const server = () => {
    const seen: Array<Seen> = [];
    let signins = 0;
    const inner: Fetch = (input, init) => {
        const received: Partial<Record<Field, unknown>> = {};
        for (const name of names) {
            if (name in init) received[name] = Reflect.get(init, name);
        }
        if (String(input).endsWith("/health")) {
            seen.push({ request: "health", fields: received });
            return Promise.resolve(new Response(null, { status: 200 }));
        }
        const raw = init.body;
        const body =
            raw instanceof ArrayBuffer
                ? cbor.decode<{ readonly id: unknown; readonly method: string }>(
                      new Uint8Array(raw),
                  )
                : { id: 0, method: "unknown" };
        const bearer = new Headers(init.headers).get("Authorization")?.replace(/^Bearer /, "");
        seen.push({ request: body.method, fields: received });
        const answer = (result: unknown) =>
            Promise.resolve(
                new Response(exactBuffer(cbor.encode({ id: body.id, result })), {
                    status: 200,
                    headers: { "Content-Type": CBOR_MEDIA_TYPE },
                }),
            );
        switch (body.method) {
            case "version":
                return answer("surrealdb-2.2.2");
            case "signin":
                signins += 1;
                return answer(signins === 1 ? "stale" : "fresh");
            default:
                return bearer === "fresh"
                    ? answer([{ status: "OK", result: 1 }])
                    : Promise.resolve(new Response("token expired", { status: 401 }));
        }
    };
    return { inner, seen };
};

/** The caller's `fetch`: it sets every field on the request it is given, and passes it on. */
const wrapping =
    (inner: Fetch): Fetch =>
    (input, init) =>
        inner(input, { ...init, ...fields });

const root: CredentialsProvider = Effect.succeed({
    username: "root",
    password: Redacted.make("root"),
});

/** Signs in, gives the session a credentials provider, runs one query, and asks for health. */
const exchange = (fetch: Fetch) =>
    run(
        Effect.gen(function* () {
            const transport = Context.get(
                yield* Layer.build(HttpTransport.layer(url, { fetch })),
                SurrealTransport,
            );
            yield* transport.ready ?? Effect.void;
            yield* transport.request({
                method: "signin",
                params: [{ user: "root", pass: "root" }],
            });
            yield* transport.credentials?.(undefined, root) ?? Effect.void;
            const query = yield* Effect.exit(
                transport.request({ method: "query", params: ["RETURN 1"] }),
            );
            const health = yield* Effect.exit(transport.request({ method: "ping", params: [] }));
            return { query, health };
        }),
    );

describe("FetchOptions: the fields a wrapping fetch sets", () => {
    test("reach the inner fetch on a call, a sign-in, a 401 renewal and /health", async () => {
        const { inner, seen } = server();
        const { query, health } = await exchange(wrapping(inner));
        expect(Exit.isSuccess(query)).toBe(true);
        expect(Exit.isSuccess(health)).toBe(true);
        expect(seen.map((each) => each.request).filter((request) => request !== "version")).toEqual(
            ["signin", "query", "signin", "query", "health"],
        );
        for (const each of seen)
            expect({ [each.request]: each.fields }).toEqual({ [each.request]: fields });
    });

    test("without the wrapping fetch, the transport sets none of them", async () => {
        const { inner, seen } = server();
        await exchange(inner);
        expect(seen.length).toBeGreaterThan(0);
        for (const each of seen) expect(each.fields).toEqual({});
    });
});

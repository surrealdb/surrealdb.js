/**
 * A call over HTTP whose token the server refuses with 401 is sent again, once, with a new token
 * from the session's credentials provider, as 2.2.2 does (`sdk/src/internal/http.ts:271-288`).
 *
 * The server answers 401 before it runs anything, so that refusal is known not to have been
 * applied: sending the call again cannot apply it twice. What a type cannot prove is the order of
 * the exchange, and that nothing else is sent again.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { SurrealAuthResolverError } from "../../../../sdk/src/errors.ts";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { Auth } from "../../../../sdk/src/Session.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import {
    type CredentialsProvider,
    SurrealTransport,
} from "../../../../sdk/src/transport/Transport.ts";
import { run, settle } from "./clock.ts";

const url = "http://127.0.0.1:8000/rpc";
const cbor = new CborCodec({});

interface Seen {
    readonly method: string;
    readonly bearer: string | undefined;
}

/**
 * A server that accepts only the token `fresh`, and issues `stale` to the first sign-in and the
 * token `next` gives to each one after it.
 */
const server = (next: () => string = () => "fresh", release = "surrealdb-2.2.2") => {
    const seen: Array<Seen> = [];
    const params: Array<unknown> = [];
    let signins = 0;
    const fetch: Fetch = (_input, init) => {
        const headers = new Headers(init.headers);
        const raw = init.body;
        const body =
            raw instanceof ArrayBuffer
                ? cbor.decode<{
                      readonly id: unknown;
                      readonly method: string;
                      readonly params?: unknown;
                  }>(new Uint8Array(raw))
                : { id: 0, method: "unknown" };
        const bearer = headers.get("Authorization")?.replace(/^Bearer /, "") ?? undefined;
        seen.push({ method: body.method, bearer });
        params.push(body.params);
        const answer = (result: unknown) =>
            Promise.resolve(
                new Response(exactBuffer(cbor.encode({ id: body.id, result })), {
                    status: 200,
                    headers: { "Content-Type": CBOR_MEDIA_TYPE },
                }),
            );
        switch (body.method) {
            case "version":
                return answer(release);
            case "signin": {
                signins += 1;
                const access = signins === 1 ? "stale" : next();
                // A 3.x server gives a refresh token with the access token.
                return answer(
                    release === "surrealdb-2.2.2"
                        ? access
                        : { access, refresh: signins === 1 ? "first" : "second" },
                );
            }
            case "revoke":
                return answer(null);
            default:
                return bearer === "fresh"
                    ? answer([{ status: "OK", result: 1 }])
                    : Promise.resolve(new Response("token expired", { status: 401 }));
        }
    };
    return { fetch, seen, params };
};

const root: CredentialsProvider = Effect.succeed({
    username: "root",
    password: Redacted.make("root"),
});

/** Signs in, gives the session `provider`, and runs one query. */
const queryAfterSignin = (fetch: Fetch, provider: CredentialsProvider | undefined) =>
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
            if (provider !== undefined) {
                yield* transport.credentials?.(undefined, provider) ?? Effect.void;
            }
            return yield* Effect.exit(transport.request({ method: "query", params: ["RETURN 1"] }));
        }),
    );

const statusOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" && typeof found.value === "object" && found.value !== null
        ? Reflect.get(found.value, "status")
        : undefined;
};

describe("a token the server refuses with 401", () => {
    test("is replaced through the credentials provider, and the call is sent again once", async () => {
        const { fetch, seen } = server();
        const exit = await queryAfterSignin(fetch, root);
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(seen.filter((each) => each.method !== "version")).toEqual([
            { method: "signin", bearer: undefined },
            { method: "query", bearer: "stale" },
            // The new sign-in does not carry the token that was refused.
            { method: "signin", bearer: undefined },
            { method: "query", bearer: "fresh" },
        ]);
    });

    test("with no credentials provider, the call fails with the 401", async () => {
        const { fetch, seen } = server();
        const exit = await queryAfterSignin(fetch, undefined);
        expect(statusOf(exit)).toBe(401);
        expect(seen.filter((each) => each.method === "query")).toHaveLength(1);
    });

    test("a provider that gives the same token again: the call is not sent again", async () => {
        const { fetch, seen } = server(() => "stale");
        const exit = await queryAfterSignin(fetch, root);
        expect(statusOf(exit)).toBe(401);
        expect(seen.filter((each) => each.method === "query")).toHaveLength(1);
    });

    test("a provider that fails: the call fails with the 401, not the provider's error", async () => {
        const { fetch, seen } = server();
        const failing: CredentialsProvider = Effect.fail(
            new SurrealAuthResolverError({ cause: "no secret" }),
        );
        const exit = await queryAfterSignin(fetch, failing);
        expect(statusOf(exit)).toBe(401);
        expect(seen.filter((each) => each.method === "query")).toHaveLength(1);
    });

    test("a replay that is refused again is not sent a third time", async () => {
        const { fetch, seen } = server(() => "also-stale");
        const exit = await queryAfterSignin(fetch, root);
        expect(statusOf(exit)).toBe(401);
        expect(seen.filter((each) => each.method === "query")).toHaveLength(2);
    });
});

/**
 * N01: who a session is has one owner, the ledger. Once the caller signed the session in itself,
 * a 401 is the call's answer: the provider is not asked and nothing is sent again as anyone else.
 */
describe("a 401 on a session the caller signed in itself", () => {
    test("fails the call with the 401; no sign-in is sent and the call is not sent again", async () => {
        const { fetch, seen } = server();
        const exit = await run(
            Effect.gen(function* () {
                const transport = Context.get(
                    yield* Layer.build(HttpTransport.layer(url, { fetch })),
                    SurrealTransport,
                );
                yield* transport.ready ?? Effect.void;
                // The provider's session first, then the caller's own sign-in takes it over.
                yield* transport.credentials?.(undefined, root) ?? Effect.void;
                yield* transport.request({
                    method: "signin",
                    params: [{ ac: "user", ns: "n", db: "d", email: "e", pass: "p" }],
                });
                return yield* Effect.exit(
                    transport.request({ method: "query", params: ["DELETE secret"] }),
                );
            }),
        );
        expect(statusOf(exit)).toBe(401);
        expect(seen.filter((each) => each.method !== "version")).toEqual([
            { method: "signin", bearer: undefined },
            { method: "query", bearer: "stale" },
        ]);
    });
});

describe("concurrent 401s on the provider's session", () => {
    test("ask the provider once and sign in once; each call is sent again once", async () => {
        const { fetch, seen } = server();
        let asked = 0;
        const counted: CredentialsProvider = Effect.suspend(() => {
            asked += 1;
            return root;
        });
        const exits = await run(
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
                yield* transport.credentials?.(undefined, counted) ?? Effect.void;
                const one = { method: "query", params: ["RETURN 1"] } as const;
                return yield* Effect.all(
                    [1, 2, 3].map(() => Effect.exit(transport.request(one))),
                    { concurrency: "unbounded" },
                );
            }),
        );
        expect(exits.every(Exit.isSuccess)).toBe(true);
        expect(asked).toBe(1);
        expect(seen.filter((each) => each.method === "signin")).toHaveLength(2);
        expect(seen.filter((each) => each.method === "query")).toHaveLength(6);
    });
});

describe("a provider that never answers a renewal", () => {
    test("is waited for only within requestTimeout: the call times out, not run", async () => {
        const { fetch, seen } = server();
        const exit = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const transport = Context.get(
                        yield* Layer.build(
                            HttpTransport.layer(url, { fetch, requestTimeout: "50 millis" }),
                        ),
                        SurrealTransport,
                    );
                    yield* transport.ready ?? Effect.void;
                    yield* transport.request({
                        method: "signin",
                        params: [{ user: "root", pass: "root" }],
                    });
                    yield* transport.credentials?.(undefined, Effect.never) ?? Effect.void;
                    return yield* Effect.exit(
                        Effect.timeoutOrElse(
                            transport.request({ method: "query", params: ["RETURN 1"] }),
                            { duration: "5 seconds", orElse: () => Effect.succeed("hung") },
                        ),
                    );
                }),
            ),
        );
        // The one query sent was refused with 401, so nothing of it ran: `sent: false`.
        const found = Exit.findErrorOption(exit);
        expect(
            found._tag === "Some" ? [found.value._tag, Reflect.get(found.value, "sent")] : exit,
        ).toEqual(["SurrealTimeoutError", false]);
        expect(seen.filter((each) => each.method === "query")).toHaveLength(1);
    });
});

describe("N03: the token a 401 renewal gave is the client's token", () => {
    test("a provider-signed client over HTTP: after a renewal, accessToken is the new token", async () => {
        const { fetch, seen } = server();
        const tokens = await run(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const before = yield* db.accessToken;
                    // The client's reader of the reports starts once its start has ended.
                    yield* settle;
                    yield* db.query("RETURN 1");
                    yield* settle;
                    return { before, after: yield* db.accessToken };
                }),
                Layer.provide(
                    Surreal.layer({ auth: Auth.provider(root) }),
                    HttpTransport.layer(url, { fetch }),
                ),
            ),
        );
        const plain = (token: typeof tokens.before) =>
            token === undefined ? undefined : Redacted.value(token);
        expect(plain(tokens.before)).toBe("stale");
        expect(seen.filter((each) => each.method === "signin")).toHaveLength(2);
        expect(plain(tokens.after)).toBe("fresh");
    });

    test("a provider-signed client over HTTP: after a renewal, revoke sends the new tokens", async () => {
        const { fetch, seen, params } = server(() => "fresh", "surrealdb-3.0.0");
        await run(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* settle;
                    yield* db.query("RETURN 1");
                    yield* settle;
                    yield* db.revoke();
                }),
                Layer.provide(
                    Surreal.layer({ auth: Auth.provider(root) }),
                    HttpTransport.layer(url, { fetch }),
                ),
            ),
        );
        const revoked = params.filter((_, index) => seen[index]?.method === "revoke");
        expect(revoked).toEqual([[{ access: "fresh", refresh: "second" }]]);
    });
});

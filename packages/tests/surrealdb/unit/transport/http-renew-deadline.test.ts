/**
 * One deadline covers an HTTP call: its `fetch`, a 401 renewal it leads or waits for, and the
 * replay after it; and `ping`. The deadline is the call's own `timeout`, else the layer's
 * `requestTimeout`. A renewal whose leader is interrupted is taken over by a call that waited.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { Auth } from "../../../../sdk/src/Session.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { type Fetch, type HttpOptions, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import {
    type CredentialsProvider,
    SurrealTransport,
} from "../../../../sdk/src/transport/Transport.ts";
import { run, settle } from "./clock.ts";

const url = "http://127.0.0.1:8000/rpc";
const cbor = new CborCodec({});

/**
 * Accepts only the token `fresh`; the first sign-in gives `stale`, each later one `fresh`. A query
 * sent with `fresh` never answers when `hangFresh` is set, and `/health` never answers.
 */
const server = (hangFresh = false) => {
    const queries: Array<string | undefined> = [];
    let signins = 0;
    const fetch: Fetch = (input, init) => {
        if (String(input).endsWith("/health")) return new Promise<Response>(() => {});
        const bearer = new Headers(init.headers).get("Authorization")?.replace(/^Bearer /, "");
        const raw = init.body;
        const body =
            raw instanceof ArrayBuffer
                ? cbor.decode<{ readonly id: unknown; readonly method: string }>(
                      new Uint8Array(raw),
                  )
                : { id: 0, method: "unknown" };
        const answer = (result: unknown) =>
            Promise.resolve(
                new Response(exactBuffer(cbor.encode({ id: body.id, result })), {
                    status: 200,
                    headers: { "Content-Type": CBOR_MEDIA_TYPE },
                }),
            );
        switch (body.method) {
            case "version":
                return answer("surrealdb-3.3.4");
            case "signin":
                signins += 1;
                return answer(signins === 1 ? "stale" : "fresh");
            default:
                queries.push(bearer);
                if (bearer !== "fresh") {
                    return Promise.resolve(new Response("token expired", { status: 401 }));
                }
                return hangFresh ? new Promise<Response>(() => {}) : answer([1]);
        }
    };
    return { fetch, queries };
};

const root = (wait: Effect.Effect<void>): CredentialsProvider =>
    Effect.as(wait, { username: "root", password: Redacted.make("root") });

/** A transport signed in with `stale`, whose session is `provider`'s. */
const signedIn = (fetch: Fetch, provider: CredentialsProvider, options: HttpOptions = {}) =>
    Effect.gen(function* () {
        const transport = Context.get(
            yield* Layer.build(HttpTransport.layer(url, { fetch, ...options })),
            SurrealTransport,
        );
        yield* transport.ready ?? Effect.void;
        yield* transport.request({ method: "signin", params: [{ user: "root", pass: "root" }] });
        yield* transport.credentials?.(undefined, provider) ?? Effect.void;
        return transport;
    });

const tagOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
    const found = Exit.findErrorOption(exit);
    if (found._tag === "None") return Exit.isSuccess(exit) ? "succeeded" : "interrupted";
    const error = Object(found.value);
    return [Reflect.get(error, "_tag"), Reflect.get(error, "sent") ?? Reflect.get(error, "status")];
};

describe("the call's own timeout bounds a 401 renewal", () => {
    test("a provider that never answers: the call times out at its limit, not sent", async () => {
        const { fetch, queries } = server();
        const exit = await run(
            Effect.gen(function* () {
                const transport = yield* signedIn(fetch, root(Effect.never));
                const call = yield* Effect.forkScoped(
                    Effect.exit(
                        transport.request({
                            method: "query",
                            params: ["RETURN 1"],
                            timeout: "1 second",
                        }),
                    ),
                );
                yield* settle;
                yield* TestClock.adjust("1 second");
                return yield* Fiber.join(call);
            }),
        );
        expect(tagOf(exit)).toEqual(["SurrealTimeoutError", false]);
        expect(queries).toEqual(["stale"]);
    });

    test("a waiter of the shared renewal times out at its own limit", async () => {
        const { fetch } = server();
        const exits = await run(
            Effect.gen(function* () {
                const transport = yield* signedIn(fetch, root(Effect.never), {
                    requestTimeout: "10 seconds",
                });
                const leader = yield* Effect.forkScoped(
                    Effect.exit(transport.request({ method: "query", params: ["RETURN 1"] })),
                );
                yield* settle;
                const waiter = yield* Effect.forkScoped(
                    Effect.exit(
                        transport.request({
                            method: "query",
                            params: ["RETURN 2"],
                            timeout: "1 second",
                        }),
                    ),
                );
                yield* settle;
                yield* TestClock.adjust("1 second");
                const early = yield* Fiber.join(waiter);
                yield* TestClock.adjust("9 seconds");
                return [early, yield* Fiber.join(leader)];
            }),
        );
        expect(exits.map(tagOf)).toEqual([
            ["SurrealTimeoutError", false],
            ["SurrealTimeoutError", false],
        ]);
    });

    test("the replay is under the same deadline, and a timeout of it says sent", async () => {
        const { fetch, queries } = server(true);
        const exit = await run(
            Effect.gen(function* () {
                const transport = yield* signedIn(fetch, root(Effect.sleep("600 millis")));
                const call = yield* Effect.forkScoped(
                    Effect.exit(
                        transport.request({
                            method: "query",
                            params: ["RETURN 1"],
                            timeout: "1 second",
                        }),
                    ),
                );
                yield* settle;
                yield* TestClock.adjust("600 millis");
                yield* settle;
                // The replay hangs: 400 ms are left of the call's second.
                yield* TestClock.adjust("400 millis");
                return yield* Fiber.join(call);
            }),
        );
        expect(tagOf(exit)).toEqual(["SurrealTimeoutError", true]);
        expect(queries).toEqual(["stale", "fresh"]);
    });
});

describe("ping over HTTP", () => {
    test("is bounded by the call's own timeout", async () => {
        const { fetch } = server();
        const exit = await run(
            Effect.gen(function* () {
                const transport = yield* signedIn(fetch, root(Effect.void));
                const call = yield* Effect.forkScoped(
                    Effect.exit(
                        transport.request({ method: "ping", params: [], timeout: "1 second" }),
                    ),
                );
                yield* settle;
                yield* TestClock.adjust("1 second");
                return yield* Fiber.join(call);
            }),
        );
        expect(tagOf(exit)).toEqual(["SurrealTimeoutError", true]);
    });
});

describe("a shared renewal whose leader is interrupted", () => {
    test("is taken over by a call that waited, which then succeeds", async () => {
        const { fetch, queries } = server();
        const exits = await run(
            Effect.gen(function* () {
                const gate = yield* Deferred.make<void>();
                const transport = yield* signedIn(fetch, root(Deferred.await(gate)));
                const leader = yield* Effect.forkScoped(
                    Effect.exit(
                        transport.request({
                            method: "query",
                            params: ["RETURN 1"],
                            timeout: "1 second",
                        }),
                    ),
                );
                yield* settle;
                const waiter = yield* Effect.forkScoped(
                    Effect.exit(transport.request({ method: "query", params: ["RETURN 2"] })),
                );
                yield* settle;
                yield* TestClock.adjust("1 second");
                const first = yield* Fiber.join(leader);
                yield* Deferred.succeed(gate, undefined);
                return [first, yield* Fiber.join(waiter)];
            }),
        );
        expect(exits.map(tagOf)).toEqual([["SurrealTimeoutError", false], "succeeded"]);
        expect(queries).toEqual(["stale", "stale", "fresh"]);
    });
});

describe("Surreal.layer's requestTimeout over the HTTP transport", () => {
    test("bounds a 401 renewal whose provider never answers again", async () => {
        const { fetch } = server();
        let asked = 0;
        // The first ask signs the client in; the renewal's ask never answers.
        const provider: CredentialsProvider = Effect.suspend(() => {
            asked += 1;
            return root(asked === 1 ? Effect.void : Effect.never);
        });
        const exit = await run(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* settle;
                    const call = yield* Effect.forkScoped(Effect.exit(db.query("RETURN 1")));
                    yield* settle;
                    yield* TestClock.adjust("1 second");
                    return yield* Fiber.join(call);
                }),
                Layer.provide(
                    Surreal.layer({ auth: Auth.provider(provider), requestTimeout: "1 second" }),
                    HttpTransport.layer(url, { fetch }),
                ),
            ),
        );
        expect(tagOf(exit)).toEqual(["SurrealTimeoutError", false]);
        expect(asked).toBe(2);
    });
});

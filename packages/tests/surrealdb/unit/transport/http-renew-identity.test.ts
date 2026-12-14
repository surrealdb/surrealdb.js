/**
 * A 401 renewal is bound to the identity it started for. While the provider is asked, the caller
 * may sign the session in as someone else: then the renewal installs nothing, and the refused call fails with its 401 and is not sent again.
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
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { run, settle } from "./clock.ts";

const url = "http://127.0.0.1:8000/rpc";
const cbor = new CborCodec({});

interface Seen {
    readonly method: string;
    readonly bearer: string | undefined;
}

/**
 * Each sign-in answers the token `<user>-token`, except the first one of `alice`, which answers
 * `stale`. Every token but `stale` is accepted.
 */
const server = (beforeRenewalAnswer?: () => Promise<void>) => {
    const seen: Array<Seen> = [];
    let alice = 0;
    const fetch: Fetch = (_input, init) => {
        const headers = new Headers(init.headers);
        const raw = init.body;
        const body =
            raw instanceof ArrayBuffer
                ? cbor.decode<{
                      readonly id: unknown;
                      readonly method: string;
                      readonly params?: ReadonlyArray<{ readonly user?: string }>;
                  }>(new Uint8Array(raw))
                : { id: 0, method: "unknown" };
        const bearer = headers.get("Authorization")?.replace(/^Bearer /, "") ?? undefined;
        seen.push({ method: body.method, bearer });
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
            case "signin": {
                const user = body.params?.[0]?.user ?? "nobody";
                if (user === "alice") alice += 1;
                if (user === "alice" && alice === 2 && beforeRenewalAnswer) {
                    return beforeRenewalAnswer().then(() => answer("alice-token"));
                }
                return answer(user === "alice" && alice === 1 ? "stale" : `${user}-token`);
            }
            default:
                return bearer !== undefined && bearer !== "stale"
                    ? answer([{ status: "OK", result: bearer }])
                    : Promise.resolve(new Response("token expired", { status: 401 }));
        }
    };
    return { fetch, seen };
};

describe("a 401 renewal while the caller signs in as someone else", () => {
    const check = async (inFlight: boolean) => {
        const gate = Deferred.makeUnsafe<void>();
        const sent = Deferred.makeUnsafe<void>();
        const { fetch, seen } = server(
            inFlight
                ? () =>
                      Effect.runPromise(
                          Effect.andThen(Deferred.succeed(sent, undefined), Deferred.await(gate)),
                      )
                : undefined,
        );
        const outcome = await run(
            Effect.gen(function* () {
                const transport = Context.get(
                    yield* Layer.build(HttpTransport.layer(url, { fetch })),
                    SurrealTransport,
                );
                yield* transport.ready ?? Effect.void;
                yield* transport.request({ method: "signin", params: [{ user: "alice" }] });
                const provider = Effect.as(inFlight ? Effect.void : Deferred.await(gate), {
                    username: "alice",
                    password: Redacted.make("secret"),
                });
                yield* transport.credentials?.(undefined, provider) ?? Effect.void;
                const refused = yield* Effect.forkScoped(
                    Effect.exit(transport.request({ method: "query", params: ["RETURN 1"] })),
                );
                // Hold either the provider or the server's answer to its sign-in.
                if (inFlight) yield* Deferred.await(sent);
                else yield* settle;
                yield* transport.request({ method: "signin", params: [{ user: "bob" }] });
                yield* Deferred.succeed(gate, undefined);
                const exit = yield* Fiber.join(refused);
                const after = yield* transport.request({ method: "query", params: ["RETURN 1"] });
                return { exit, after };
            }),
        );
        const found = Exit.findErrorOption(outcome.exit);
        expect(found._tag === "Some" ? Reflect.get(Object(found.value), "status") : "ok").toBe(401);
        // The refused call was sent once, as alice; the next call runs as bob.
        expect(seen.filter((each) => each.method === "query")).toEqual([
            { method: "query", bearer: "stale" },
            { method: "query", bearer: "bob-token" },
        ]);
        expect(outcome.after).toEqual([{ status: "OK", result: "bob-token" }]);
        expect(seen.filter((each) => each.method === "signin")).toHaveLength(inFlight ? 3 : 2);
    };
    test("leaves the caller's identity current and does not send the refused call again", () =>
        check(false));
    test("a late renewal answer cannot replace a newer sign-in", () => check(true));
});

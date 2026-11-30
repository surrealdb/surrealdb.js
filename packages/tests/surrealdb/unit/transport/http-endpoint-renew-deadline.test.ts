/**
 * One deadline over an HTTP endpoint request and its renewal (decision 19), through the HTTP
 * transport's own `Capability.Endpoints`: a request to `/import` whose token was refused with 401
 * is sent again with a renewed token, and the resend gets only what is left of the request's
 * limit, set when it started. Under a 5 s limit, a refusal that came after 4 s leaves the resend
 * 1 s, not 5 s more. `unit/client/endpoint-deadline.test.ts` proves the same of the shared
 * renewal; this proves the HTTP transport's path, which is its own.
 */
import { expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { SurrealTimeoutError } from "../../../../sdk/src/errors.ts";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import {
    type CredentialsProvider,
    type EndpointRequest,
    SurrealTransport,
} from "../../../../sdk/src/transport/Transport.ts";
import { run, settle } from "./clock.ts";

const cbor = new CborCodec({});

/**
 * A server behind `fetch` that gives each sign-in a token of its own, and holds each request to
 * `/import` until the test answers it: the first with `refuse`, each later one never.
 */
const server = () => {
    const imports: Array<string | undefined> = [];
    let refuse: ((answer: Response) => void) | undefined;
    let signins = 0;
    const fetch: Fetch = (input, init) => {
        if (input.pathname.endsWith("/rpc")) {
            const raw = init.body;
            const call =
                raw instanceof ArrayBuffer
                    ? cbor.decode<{ readonly id: unknown; readonly method: string }>(
                          new Uint8Array(raw),
                      )
                    : { id: 0, method: "unknown" };
            if (call.method === "signin") signins += 1;
            const result =
                call.method === "version"
                    ? "surrealdb-3.3.4"
                    : call.method === "signin"
                      ? `token-${signins}`
                      : null;
            return Promise.resolve(
                new Response(exactBuffer(cbor.encode({ id: call.id, result })), {
                    status: 200,
                    headers: { "Content-Type": CBOR_MEDIA_TYPE },
                }),
            );
        }
        imports.push(new Headers(init.headers).get("Authorization") ?? undefined);
        return new Promise<Response>((resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
            if (imports.length === 1) refuse = resolve;
        });
    };
    return {
        fetch,
        imports,
        refuse: () => refuse?.(new Response("token expired", { status: 401 })),
    };
};

const root: CredentialsProvider = Effect.succeed({
    username: "root",
    password: Redacted.make("root"),
});

const importing: EndpointRequest = {
    method: "POST",
    path: "/import",
    headers: { Accept: "application/json", "Content-Type": "text/plain" },
    body: "CREATE a;",
    recheck: () => undefined,
};

test("over HTTP, a renewed endpoint request's resend gets only what is left of its deadline", async () => {
    const { fetch, imports, refuse } = server();
    const outcome = await run(
        Effect.gen(function* () {
            const built = yield* Layer.build(
                HttpTransport.layer("http://h:8000", { fetch, requestTimeout: "5 seconds" }),
            );
            const transport = Context.get(built, SurrealTransport);
            yield* transport.ready ?? Effect.void;
            yield* transport.request({
                method: "signin",
                params: [{ user: "root", pass: "root" }],
            });
            yield* transport.credentials?.(undefined, root) ?? Effect.void;
            const fiber = yield* Effect.forkScoped(
                Effect.exit(Context.get(built, Capability.Endpoints).request(importing)),
            );
            yield* settle;
            // The refusal comes 4 s into the 5 s limit; the renewal and the resend follow at once.
            yield* TestClock.adjust("4 seconds");
            refuse();
            yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
            yield* settle;
            yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
            yield* settle;
            const resent = imports.length;
            // 1 s more is the end of the request's limit: a resend given 5 s more would still wait.
            yield* TestClock.adjust("1 second");
            yield* settle;
            return { resent, exit: fiber.pollUnsafe() };
        }),
    );
    expect(outcome.resent).toBe(2);
    expect(imports).toEqual(["Bearer token-1", "Bearer token-2"]);
    expect(outcome.exit).toEqual(Exit.succeed(Exit.fail(new SurrealTimeoutError({ sent: true }))));
});

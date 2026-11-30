/**
 * The HTTP layer's own lifetime and its version check, against a fake `fetch` under the test
 * clock: closing the layer ends dispatch (decision 22, F11 and F17), the version check takes the
 * request timeout (F15), and a call that names a transaction is refused, never sent outside it
 * (F29).
 *
 * What a type proves is not here: the errors each call can fail with are in
 * `typecheck/transport/http.ts`. A test is left for what happens in time.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import type { TransactionId } from "../../../../sdk/src/Brand.ts";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { run, settle } from "./clock.ts";

const url = "http://127.0.0.1:8000/rpc";
const cbor = new CborCodec({});

/**
 * A server that answers `version` at once and holds every other call until its signal aborts.
 * It counts each `fetch` and each abort.
 */
const stalling = () => {
    const methods: Array<string> = [];
    let aborted = 0;
    const fetch: Fetch = (_input, init) => {
        const raw = init.body;
        const body =
            raw instanceof ArrayBuffer
                ? cbor.decode<{ readonly id: unknown; readonly method: string }>(
                      new Uint8Array(raw),
                  )
                : { id: 0, method: "unknown" };
        methods.push(body.method);
        if (body.method === "version") {
            return Promise.resolve(
                new Response(exactBuffer(cbor.encode({ id: body.id, result: "surrealdb-3.3.4" })), {
                    status: 200,
                    headers: { "Content-Type": CBOR_MEDIA_TYPE },
                }),
            );
        }
        return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
                aborted += 1;
                reject(new Error("aborted"));
            });
        });
    };
    return {
        fetch,
        methods,
        aborted: () => aborted,
    };
};

/** The tag of an exit's error, its reason, or "success". */
const outcomeOf = (exit: Exit.Exit<unknown, { readonly _tag: string }>): string => {
    if (Exit.isSuccess(exit)) return "success";
    const found = Exit.findErrorOption(exit);
    if (found._tag === "None") return "no error";
    const reason = Reflect.get(found.value, "reason");
    return typeof reason === "string" ? `${found.value._tag} ${reason}` : found.value._tag;
};

/** The tag of the cause an exit's `SurrealConnectError` holds. */
const causeTagOf = (exit: Exit.Exit<unknown, { readonly _tag: string }>): unknown => {
    const found = Exit.findErrorOption(exit);
    if (found._tag === "None") return undefined;
    const cause: unknown = Reflect.get(found.value, "cause");
    return typeof cause === "object" && cause !== null ? Reflect.get(cause, "_tag") : undefined;
};

describe("closing the HTTP layer ends dispatch (decision 22)", () => {
    test("F11: a call made after the scope closed fails at once, unsent, and fetch is not called", async () => {
        const server = stalling();
        const outcome = await run(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const transport = Context.get(
                    yield* Layer.buildWithScope(
                        HttpTransport.layer(url, { fetch: server.fetch }),
                        scope,
                    ),
                    SurrealTransport,
                );
                yield* transport.ready ?? Effect.void;
                yield* Scope.close(scope, Exit.void);
                const status = yield* transport.status.current;
                const exit = yield* Effect.exit(
                    transport.request({ method: "query", params: ["RETURN 7"] }),
                );
                return { status, exit: outcomeOf(exit) };
            }),
        );
        expect(outcome).toEqual({
            status: "closed",
            exit: "SurrealConnectionUnavailableError closed",
        });
        expect(server.methods).toEqual(["version"]);
    });

    test("F11, F17: a call stalled in flight settles when the scope closes, and its fetch is aborted", async () => {
        const server = stalling();
        const outcome = await run(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const transport = Context.get(
                    yield* Layer.buildWithScope(
                        HttpTransport.layer(url, { fetch: server.fetch }),
                        scope,
                    ),
                    SurrealTransport,
                );
                yield* transport.ready ?? Effect.void;
                const stalled = yield* Effect.forkScoped(
                    Effect.exit(transport.request({ method: "query", params: ["SLEEP 1h"] })),
                );
                yield* settle;
                yield* Scope.close(scope, Exit.void);
                return outcomeOf(yield* Fiber.join(stalled));
            }),
        );
        expect(outcome).toBe("SurrealCallTerminatedError closed");
        expect(server.methods).toEqual(["version", "query"]);
        expect(server.aborted()).toBe(1);
    });
});

describe("the version check (decision 23)", () => {
    test("F15: a server that accepts and never answers fails `ready` at the request timeout", async () => {
        const never: Fetch = (_input, init) =>
            new Promise<Response>((_resolve, reject) => {
                init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            });
        const outcome = await run(
            Effect.gen(function* () {
                const transport = Context.get(
                    yield* Layer.build(
                        HttpTransport.layer(url, { fetch: never, requestTimeout: "50 millis" }),
                    ),
                    SurrealTransport,
                );
                const ready = yield* Effect.forkScoped(Effect.exit(transport.ready ?? Effect.void));
                yield* settle;
                yield* TestClock.adjust("49 millis");
                yield* settle;
                const early = ready.pollUnsafe();
                yield* TestClock.adjust("1 millis");
                const exit = yield* Fiber.join(ready);
                return {
                    early: early === undefined ? "waiting" : "settled",
                    exit: outcomeOf(exit),
                    cause: causeTagOf(exit),
                    status: yield* transport.status.current,
                };
            }),
        );
        expect(outcome).toEqual({
            early: "waiting",
            exit: "SurrealConnectError",
            cause: "SurrealTimeoutError",
            status: "closed",
        });
    });
});

describe("a transaction over HTTP", () => {
    test("F29: a call that names a transaction is refused unsent, never sent outside it", async () => {
        const server = stalling();
        // type assertion: a transaction's id is sealed; the test names one no server issued, to
        // reach the transport's own refusal through `request`.
        const transaction = "0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f70" as TransactionId;
        const outcome = await run(
            Effect.gen(function* () {
                const transport = Context.get(
                    yield* Layer.build(HttpTransport.layer(url, { fetch: server.fetch })),
                    SurrealTransport,
                );
                yield* transport.ready ?? Effect.void;
                const exit = yield* Effect.exit(
                    transport.request({ method: "query", params: ["RETURN 1"], transaction }),
                );
                return outcomeOf(exit);
            }),
        );
        expect(outcome).toBe("SurrealEncodeError");
        expect(server.methods).toEqual(["version"]);
    });
});

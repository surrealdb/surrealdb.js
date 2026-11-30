/**
 * The layers of the WebSocket and HTTP transports, built and used (decisions 15, 23, 30 and 34).
 *
 * The types prove what each layer provides, fails with and needs
 * (`typecheck/transport/layers.ts`). What a type cannot prove: that every capability holds its own
 * connection's identity, that building a layer twice makes two connections, and what each
 * capability sends.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec, Uuid } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { MAXIMUM_VERSION, MINIMUM_VERSION } from "../../../../sdk/src/internal/version.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { WebSocketTransport } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "./clock.ts";
import { answer, fakeServer } from "./fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";
const everySecond = Schedule.spaced("1 second");

describe("WebSocketTransport.layer", () => {
    test("every capability holds the transport's own connection, and the transport is ready", async () => {
        const server = fakeServer();
        const same = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    WebSocketTransport.layer(url, { dial: server.dial, reconnect: everySecond }),
                );
                const transport = Context.get(context, SurrealTransport);
                yield* transport.ready ?? Effect.void;
                expect(yield* transport.status.current).toBe("connected");
                return [
                    Context.get(context, Capability.Live).connection,
                    Context.get(context, Capability.Sessions).connection,
                    Context.get(context, Capability.Transactions).connection,
                    Context.get(context, Capability.Streaming).connection,
                ].every((connection) => connection === transport.connection);
            }),
        );
        expect(same).toBe(true);
    });

    test("building the layer twice makes two connections, each with its own identity", async () => {
        const server = fakeServer();
        const [first, second] = await run(
            Effect.gen(function* () {
                const made = WebSocketTransport.layer(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const a = Context.get(yield* Layer.build(made), SurrealTransport);
                const b = Context.get(yield* Layer.build(made), SurrealTransport);
                return [a.connection, b.connection] as const;
            }),
        );
        expect(first).not.toBe(second);
        expect(server.sockets).toHaveLength(2);
    });

    test("a session is attached under an id the transport made, and detached by it", async () => {
        const server = fakeServer();
        const session = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    WebSocketTransport.layer(url, { dial: server.dial, reconnect: everySecond }),
                );
                const sessions = Context.get(context, Capability.Sessions);
                const attach = yield* Effect.forkScoped(sessions.attach);
                yield* settle;
                answer(server, "attach", null);
                const session = yield* Fiber.join(attach);
                const detach = yield* Effect.forkScoped(sessions.detach(session));
                yield* settle;
                answer(server, "detach", null);
                yield* Fiber.join(detach);
                return session;
            }),
        );
        const [attach] = server.received.filter((each) => each.method === "attach");
        expect(attach?.session).toBeInstanceOf(Uuid);
        expect(String(attach?.session)).toBe(session);
        expect(server.received.filter((each) => each.method === "detach")).toHaveLength(1);
    });

    test("a transaction begins with the server's id, and commits by it", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const transactionId = new Uuid("0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f71");
        const transaction = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    WebSocketTransport.layer(url, { dial: server.dial, reconnect: everySecond }),
                );
                const transactions = Context.get(context, Capability.Transactions);
                const begin = yield* Effect.forkScoped(transactions.begin(undefined));
                yield* settle;
                answer(server, "begin", transactionId);
                const transaction = yield* Fiber.join(begin);
                const commit = yield* Effect.forkScoped(
                    transactions.commit(transaction, undefined),
                );
                yield* settle;
                answer(server, "commit", null);
                yield* Fiber.join(commit);
                return transaction;
            }),
        );
        expect(String(transaction)).toBe(transactionId.toString());
        const [commit] = server.received.filter((each) => each.method === "commit");
        const params = commit?.params;
        expect(Array.isArray(params) ? String(params[0]) : undefined).toBe(transaction);
    });

    test("F35: an answer to begin that is not a UUID fails with unexpected-answer, and nothing is committed", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const outcomes = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    WebSocketTransport.layer(url, { dial: server.dial, reconnect: everySecond }),
                );
                const transactions = Context.get(context, Capability.Transactions);
                const outcomes: Array<unknown> = [];
                for (const answered of ["not-a-uuid", 42]) {
                    const begin = yield* Effect.forkScoped(
                        Effect.exit(transactions.begin(undefined)),
                    );
                    yield* settle;
                    answer(server, "begin", answered);
                    const found = Exit.findErrorOption(yield* Fiber.join(begin));
                    outcomes.push(
                        found._tag === "Some" && found.value._tag === "SurrealProtocolError"
                            ? found.value.reason
                            : found._tag,
                    );
                }
                // Text that parses as a UUID is the server's id, as a decoded one is.
                const begin = yield* Effect.forkScoped(transactions.begin(undefined));
                yield* settle;
                answer(server, "begin", "0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f71");
                outcomes.push(String(yield* Fiber.join(begin)));
                return outcomes;
            }),
        );
        expect(outcomes).toEqual([
            "unexpected-answer",
            "unexpected-answer",
            "0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f71",
        ]);
        expect(server.received.filter((each) => each.method === "commit")).toHaveLength(0);
    });

    test("a server before 3.0 has no interactive transactions: begin fails before anything is sent", async () => {
        const server = fakeServer();
        const exit = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    WebSocketTransport.layer(url, { dial: server.dial, reconnect: everySecond }),
                );
                const transport = Context.get(context, SurrealTransport);
                yield* transport.ready ?? Effect.void;
                return yield* Effect.exit(
                    Context.get(context, Capability.Transactions).begin(undefined),
                );
            }),
        );
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" ? found.value._tag : undefined).toBe(
            "SurrealUnsupportedFeatureError",
        );
        expect(server.received.map((each) => each.method)).toEqual(["version"]);
    });
});

describe("HttpTransport.layer", () => {
    const cbor = new CborCodec({});
    const reply = (id: unknown, result: unknown) =>
        new Response(exactBuffer(cbor.encode({ id, result })), {
            status: 200,
            headers: { "Content-Type": CBOR_MEDIA_TYPE },
        });

    test("the session's selection and token travel with each call, learned from the calls", async () => {
        const seen: Array<{ method: unknown; headers: Record<string, string> }> = [];
        const fetch: Fetch = (_input, init) => {
            const body =
                init.body instanceof ArrayBuffer
                    ? cbor.decode<Record<string, unknown>>(new Uint8Array(init.body))
                    : {};
            seen.push({
                method: body.method,
                headers: Object.fromEntries(new Headers(init.headers).entries()),
            });
            const result =
                body.method === "version"
                    ? "surrealdb-3.3.4"
                    : body.method === "signin"
                      ? "the-token"
                      : [1];
            return Promise.resolve(reply(body.id, result));
        };
        await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    HttpTransport.layer("http://127.0.0.1:8000/rpc", { fetch }),
                );
                const transport = Context.get(context, SurrealTransport);
                yield* transport.ready ?? Effect.void;
                expect(transport.supports("query-streaming")).toBe(true);
                yield* transport.request({ method: "use", params: ["ns", "db"] });
                yield* transport.request({ method: "signin", params: [{ user: "u", pass: "p" }] });
                yield* transport.request({ method: "query", params: ["RETURN 1"] });
            }),
        );
        // `use` is answered by the transport itself; the query carries what it selected.
        expect(seen.map((each) => each.method)).toEqual(["version", "signin", "query"]);
        const query = seen[2]?.headers;
        expect(query?.["surreal-ns"]).toBe("ns");
        expect(query?.["surreal-db"]).toBe("db");
        expect(query?.authorization).toBe("Bearer the-token");
    });

    test("a server whose version is out of range fails ready, with the version, the minimum and the maximum", async () => {
        const fetch: Fetch = (_input, init) => {
            const body =
                init.body instanceof ArrayBuffer
                    ? cbor.decode<Record<string, unknown>>(new Uint8Array(init.body))
                    : {};
            return Promise.resolve(reply(body.id, "surrealdb-1.5.0"));
        };
        const exit = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    HttpTransport.layer("http://127.0.0.1:8000/rpc", { fetch }),
                );
                const transport = Context.get(context, SurrealTransport);
                return yield* Effect.exit(transport.ready ?? Effect.void);
            }),
        );
        const found = Exit.findErrorOption(exit);
        const error = found._tag === "Some" ? found.value : undefined;
        expect(error?._tag).toBe("SurrealUnsupportedVersionError");
        // 2.2.2's UnsupportedVersionError kept all three, over HTTP as over WebSocket.
        expect(
            error?._tag === "SurrealUnsupportedVersionError"
                ? [error.version, error.minimum, error.maximum]
                : undefined,
        ).toEqual(["surrealdb-1.5.0", MINIMUM_VERSION, MAXIMUM_VERSION]);
    });
});

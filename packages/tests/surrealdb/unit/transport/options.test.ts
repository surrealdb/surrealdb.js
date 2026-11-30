/**
 * The options of the two transports that replace 2.2.2's `versionCheck`, `pingInterval` and
 * `pongTimeout` (`types/surreal.ts`), as run-time behaviour a type cannot show. That the heartbeat
 * is given as two lengths of time is `typecheck/transport/websocket.ts`: `halfHeartbeat`.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as TestClock from "effect/testing/TestClock";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { connect, open } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "./clock.ts";
import { fakeServer } from "./fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";
const once = Schedule.recurs(0);
const tooOld = "surrealdb-1.5.0";

const tagOf = (exit: Exit.Exit<unknown, { readonly _tag: string }>): string | undefined => {
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" ? found.value._tag : "success";
};

/** A `fetch` whose server reports `version`, and answers every other call with `[]`. */
const httpServer = (version: string): Fetch => {
    const codec = new CborCodec({});
    return (_input, init) => {
        const raw = init.body;
        const body =
            raw instanceof ArrayBuffer
                ? codec.decode<{ readonly id: unknown; readonly method: string }>(
                      new Uint8Array(raw),
                  )
                : { id: 0, method: "unknown" };
        const result = body.method === "version" ? version : [];
        return Promise.resolve(
            new Response(exactBuffer(codec.encode({ id: body.id, result })), {
                status: 200,
                headers: { "Content-Type": CBOR_MEDIA_TYPE },
            }),
        );
    };
};

describe("versionCheck of 2.2.2: checkVersion", () => {
    test("over WebSocket a server outside the supported versions is refused, and not dialled again", async () => {
        const server = fakeServer({ version: tooOld });
        const exit = await run(
            Effect.exit(
                connect(url, { dial: server.dial, reconnect: Schedule.spaced("1 second") }),
            ),
        );
        expect(tagOf(exit)).toBe("SurrealUnsupportedVersionError");
        expect(server.sockets).toHaveLength(1);
    });

    test("over WebSocket checkVersion: false connects to it all the same", async () => {
        const server = fakeServer({ version: tooOld });
        const exit = await run(
            Effect.exit(connect(url, { dial: server.dial, reconnect: once, checkVersion: false })),
        );
        expect(tagOf(exit)).toBe("success");
    });

    test("over HTTP the same, by the version the server reports to ready", async () => {
        const ready = (checkVersion: boolean) =>
            run(
                Effect.gen(function* () {
                    const transport = Context.get(
                        yield* Layer.build(
                            HttpTransport.layer("http://127.0.0.1:8000", {
                                fetch: httpServer(tooOld),
                                checkVersion,
                            }),
                        ),
                        SurrealTransport,
                    );
                    return yield* Effect.exit(transport.ready ?? Effect.void);
                }),
            );
        expect(tagOf(await ready(true))).toBe("SurrealUnsupportedVersionError");
        expect(tagOf(await ready(false))).toBe("success");
    });
});

describe("pingInterval and pongTimeout of 2.2.2: heartbeat", () => {
    test("an interval of zero sends no ping, however long the socket is open", async () => {
        const server = fakeServer();
        await run(
            Effect.gen(function* () {
                yield* connect(url, {
                    dial: server.dial,
                    reconnect: once,
                    heartbeat: { interval: 0, timeout: "10 seconds" },
                });
                for (let minute = 0; minute < 10; minute++) {
                    yield* TestClock.adjust("1 minute");
                    yield* settle;
                }
            }),
        );
        expect(server.received.filter((request) => request.method === "ping")).toHaveLength(0);
    });

    test("a ping is sent every interval the options name", async () => {
        const server = fakeServer();
        await run(
            Effect.gen(function* () {
                yield* connect(url, {
                    dial: server.dial,
                    reconnect: once,
                    heartbeat: { interval: "5 seconds", timeout: "1 second" },
                });
                for (let tick = 0; tick < 3; tick++) {
                    yield* TestClock.adjust("5 seconds");
                    yield* settle;
                    for (const ping of server.pending("ping")) server.result(ping, null);
                    yield* settle;
                }
            }),
        );
        expect(server.received.filter((request) => request.method === "ping")).toHaveLength(3);
    });

    test("a timeout of zero is no heartbeat it can keep: ready fails at once, and nothing is dialled", async () => {
        const server = fakeServer();
        const exit = await run(
            Effect.gen(function* () {
                const connection = yield* open(url, {
                    dial: server.dial,
                    heartbeat: { interval: "5 seconds", timeout: 0 },
                });
                return yield* Effect.exit(connection.ready);
            }),
        );
        expect(tagOf(exit)).toBe("SurrealConnectError");
        expect(server.sockets).toHaveLength(0);
    });
});

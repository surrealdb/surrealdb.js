/**
 * Ported in part from `packages/tests/surrealdb/unit/shaped.test.ts` of 2.2.2: negotiating the
 * `shaped` format over WebSocket. 2.2.2's `shaped` option is a `shaped` codec in 3.0's `codecs`.
 *
 * The other half of 2.2.2's file, the blocks a shaped connection's answers and stream frames
 * carry, is read by the connection's wire (`@surrealdb/connection`, `frames.ts`), and is tested
 * with it.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec, ShapedCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import { connect } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "./clock.ts";
import { answer, type FakeServer, fakeServer } from "./fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";
const shaped = new ShapedCodec({});
const withShaped = { cbor: new CborCodec({}), cbor2: shaped, shaped };

/** Connects, makes one call, and gives what each socket was offered and what it settled on. */
const negotiate = (server: FakeServer, codecs: typeof withShaped | undefined) =>
    run(
        Effect.gen(function* () {
            const connection = yield* connect(url, {
                dial: server.dial,
                reconnect: Schedule.spaced("1 second"),
                ...(codecs === undefined ? {} : { codecs }),
            });
            const fiber = yield* Effect.forkScoped(
                connection.request({ method: "query", params: ["RETURN 1"] }),
            );
            yield* settle;
            answer(server, "query", [1]);
            return yield* Fiber.join(fiber);
        }),
    );

describe("negotiating shaped over WebSocket", () => {
    test("offers shaped alone, never beside cbor, and a server that takes it is spoken to in it", async () => {
        const server = fakeServer({ sockets: () => ({ open: "shaped" }) });
        expect(await negotiate(server, withShaped)).toEqual([1]);
        // A server picks the first of its own list that the client offered, and shaped is last
        // there: offered beside cbor, it would never be picked.
        expect(server.sockets.map((socket) => socket.offer)).toEqual([["shaped"]]);
        expect(server.sockets[0]?.protocol).toBe("shaped");
    });

    test("falls back to the cbor ladder when the server does not know the name", async () => {
        const server = fakeServer({
            sockets: (index) => (index === 0 ? "refuse" : { open: "cbor.2" }),
        });
        expect(await negotiate(server, withShaped)).toEqual([1]);
        expect(server.sockets.map((socket) => socket.offer)).toEqual([
            ["shaped"],
            ["cbor.2", "cbor"],
        ]);
        expect(server.sockets[1]?.protocol).toBe("cbor.2");
    });

    test("does not offer shaped at all when no shaped codec was given", async () => {
        const server = fakeServer();
        expect(await negotiate(server, undefined)).toEqual([1]);
        expect(server.sockets.flatMap((socket) => socket.offer)).not.toContain("shaped");
    });
});

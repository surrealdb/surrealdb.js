/**
 * The error rows of `v3/PARITY.md` that name a reason the WebSocket transport gives at run time,
 * not only a type: 2.2.2's `ReconnectExhaustionError` is `SurrealConnectionUnavailableError`
 * with `reason: "reconnect-exhausted"`, given to a call that waited while the transport
 * reconnected, once the reconnect schedule gives up. 2.2.2's `SurrealSqonError` for a frame the
 * codec cannot read is `SurrealProtocolError` with `reason: "unreadable-frame"`.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as TestClock from "effect/testing/TestClock";
import { type Fetch, make } from "../../../../sdk/src/transport/Http.ts";
import { connect } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "../transport/clock.ts";
import { fakeServer } from "../transport/fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";

describe("ReconnectExhaustionError", () => {
    test("a call that waited while reconnecting fails with reconnect-exhausted when the schedule gives up", async () => {
        const server = fakeServer({
            sockets: (index) => (index === 0 ? { open: "cbor" } : "refuse"),
        });
        const exit = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: Schedule.spaced("1 second").pipe(Schedule.upTo({ times: 2 })),
                });
                server.sockets[0]?.emit("close", { code: 1006 });
                yield* settle;
                const call = yield* Effect.forkScoped(
                    Effect.exit(connection.request({ method: "query", params: ["RETURN 1"] })),
                );
                for (let step = 0; step < 4; step++) {
                    yield* TestClock.adjust("1 second");
                    yield* settle;
                }
                return yield* Fiber.join(call);
            }),
        );
        const found = Exit.findErrorOption(exit);
        expect(found?._tag === "Some" ? found.value : undefined).toMatchObject({
            _tag: "SurrealConnectionUnavailableError",
            reason: "reconnect-exhausted",
        });
        expect(server.received.filter((each) => each.method === "query")).toHaveLength(0);
    });
});

describe("SurrealSqonError", () => {
    test("an answer the codec cannot read is SurrealProtocolError, unreadable-frame", async () => {
        const fetch: Fetch = () =>
            Promise.resolve(new Response(new Uint8Array([0xff, 0xff]), { status: 200 }));
        const exit = await Effect.runPromise(
            Effect.exit(
                make("http://127.0.0.1:8000/rpc", { fetch }).request({
                    method: "query",
                    params: ["RETURN 1"],
                }),
            ),
        );
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" ? found.value : undefined).toMatchObject({
            _tag: "SurrealProtocolError",
            reason: "unreadable-frame",
        });
    });
});

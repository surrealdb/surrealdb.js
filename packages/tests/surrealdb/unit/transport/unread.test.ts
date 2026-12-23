/**
 * The client's half of the undo of a result its caller never read. A call that carries a
 * clean-up is answered while its caller can no longer take the answer: here the server answers
 * from inside `send`, in the step that registers the call, and the caller was interrupted in the
 * same step. The call is settled with a result, and its caller's wait ends without it. The client
 * withdraws it as unread, so the connection undoes what it made, once. The connection's half is
 * proved by `unit/machine/unread.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { Uuid } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type { Call } from "../../../../sdk/src/transport/Transport.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { WebSocketTransport } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "./clock.ts";
import { fakeServer, type Received } from "./fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";
const registered = new Uuid("0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f72");

/** A registration whose clean-up is the `KILL` of the query its answer names. */
const registration: Call = {
    method: "query",
    params: ["LIVE SELECT * FROM person"],
    compensate: (answer) =>
        Array.isArray(answer)
            ? { method: "query", params: ["KILL $uuid", { uuid: answer[0] }] }
            : undefined,
};

const isKill = (request: Received): boolean =>
    Array.isArray(request.params) && request.params[0] === "KILL $uuid";

describe("a settled call withdrawn unread, through the client", () => {
    test("a registration answered in the turn its caller was interrupted is killed, once", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const { exit, kills } = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    WebSocketTransport.layer(url, {
                        dial: server.dial,
                        reconnect: Schedule.spaced("1 second"),
                    }),
                );
                const transport = Context.get(context, SurrealTransport);
                yield* settle;
                const [socket] = server.sockets;
                if (socket === undefined) throw new Error("no socket");
                // The caller, interrupted by the server's answer, both from inside `send`.
                const caller: { fiber?: Fiber.Fiber<unknown, unknown> } = {};
                const serve = socket.onSend;
                socket.onSend = (frame) => {
                    serve?.(frame);
                    const request = server.received.at(-1);
                    if (request === undefined) return;
                    if (
                        !Array.isArray(request.params) ||
                        request.params[0] !== "LIVE SELECT * FROM person"
                    )
                        return;
                    caller.fiber?.interruptUnsafe();
                    server.result(request, [registered]);
                };
                const fiber = yield* Effect.forkScoped(transport.request(registration));
                caller.fiber = fiber;
                const exit = yield* Fiber.await(fiber);
                yield* settle;
                return { exit, kills: server.received.filter(isKill) };
            }),
        );
        // The caller did not read the answer: it was interrupted.
        expect(Exit.hasInterrupts(exit)).toBe(true);
        // What the answer made is killed, by the id it named, once.
        expect(kills).toHaveLength(1);
        expect(kills[0]?.params).toStrictEqual(["KILL $uuid", { uuid: registered }]);
    });
});

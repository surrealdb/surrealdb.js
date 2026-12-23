/**
 * A live registration or a session's `attach`, written, withdrawn at its deadline and answered
 * after all, is undone once by a new call: the query the late answer names is killed, and the
 * session is detached. The caller keeps its timeout, and the client is still usable.
 */
import { describe, expect, test } from "bun:test";
import { Uuid } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as TestClock from "effect/testing/TestClock";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { killLate } from "../../../../sdk/src/Live.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { WebSocketTransport } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "./clock.ts";
import { answer, fakeServer } from "./fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";
const late = new Uuid("0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f72");

const param = (request: { readonly params: unknown }, index: number): unknown =>
    Array.isArray(request.params) ? request.params[index] : undefined;

const tagOf = (exit: Exit.Exit<unknown, unknown>, key: string): unknown => {
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" ? Reflect.get(Object(found.value), key) : "none";
};

describe("a written registration or attach answered after its deadline", () => {
    test("a live registration's late answer names the query that is killed", () => {
        const call = killLate(undefined)([{ status: "OK", result: late, time: "" }]);
        expect(call?.method).toBe("query");
        expect(call?.params[0]).toBe("KILL $uuid");
        expect(Reflect.get(Object(call?.params[1]), "uuid")).toBe(late);
        expect(killLate(undefined)([{ status: "ERR", result: "no", time: "" }])).toBeUndefined();
    });

    test("a live registration answered late is killed once, and the client is still usable", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const outcome = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    WebSocketTransport.layer(url, {
                        dial: server.dial,
                        reconnect: Schedule.spaced("1 second"),
                    }),
                );
                const transport = Context.get(context, SurrealTransport);
                const registering = yield* Effect.forkScoped(
                    Effect.exit(
                        transport.request({
                            method: "query",
                            params: ["LIVE SELECT * FROM person", {}],
                            timeout: "1 second",
                            compensate: killLate(undefined),
                        }),
                    ),
                );
                yield* settle;
                expect(server.pending("query")).toHaveLength(1);
                yield* TestClock.adjust("1 second");
                yield* settle;
                const exit = yield* Fiber.join(registering);
                answer(server, "query", [{ status: "OK", result: late, time: "" }]);
                yield* settle;
                const kills = server.received.filter(
                    (each) => each.method === "query" && param(each, 0) === "KILL $uuid",
                );
                answer(server, "query", [{ status: "OK", result: null, time: "" }]);
                yield* settle;
                const after = yield* Effect.forkScoped(
                    transport.request({ method: "query", params: ["RETURN 1"] }),
                );
                yield* settle;
                answer(server, "query", [{ status: "OK", result: 1, time: "" }]);
                return { exit, kills, after: yield* Effect.exit(Fiber.join(after)) };
            }),
        );
        expect(tagOf(outcome.exit, "_tag")).toBe("SurrealTimeoutError");
        expect(tagOf(outcome.exit, "sent")).toBe(true);
        expect(outcome.kills).toHaveLength(1);
        expect(
            String(
                Reflect.get(
                    Object(outcome.kills[0] === undefined ? undefined : param(outcome.kills[0], 1)),
                    "uuid",
                ),
            ),
        ).toBe(late.toString());
        const lives = server.received.filter(
            (each) => each.method === "query" && param(each, 0) === "LIVE SELECT * FROM person",
        );
        expect(lives).toHaveLength(1);
        expect(Exit.isSuccess(outcome.after)).toBe(true);
    });

    test("an attach answered late is detached once, and the client is still usable", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const outcome = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    WebSocketTransport.layer(url, {
                        dial: server.dial,
                        reconnect: Schedule.spaced("1 second"),
                        requestTimeout: "1 second",
                    }),
                );
                const sessions = Context.get(context, Capability.Sessions);
                const transport = Context.get(context, SurrealTransport);
                const attaching = yield* Effect.forkScoped(Effect.exit(sessions.attach));
                yield* settle;
                const attached = server.pending("attach");
                expect(attached).toHaveLength(1);
                yield* TestClock.adjust("1 second");
                yield* settle;
                const exit = yield* Fiber.join(attaching);
                answer(server, "attach", null);
                yield* settle;
                const detaches = server.received.filter((each) => each.method === "detach");
                for (const each of server.pending("detach")) server.result(each, null);
                yield* settle;
                const after = yield* Effect.forkScoped(
                    transport.request({ method: "query", params: ["RETURN 1"] }),
                );
                yield* settle;
                answer(server, "query", [{ status: "OK", result: 1, time: "" }]);
                return {
                    exit,
                    detaches,
                    session: attached[0]?.session,
                    after: yield* Effect.exit(Fiber.join(after)),
                };
            }),
        );
        expect(tagOf(outcome.exit, "_tag")).toBe("SurrealTimeoutError");
        expect(tagOf(outcome.exit, "sent")).toBe(true);
        expect(outcome.detaches).toHaveLength(1);
        expect(outcome.session).toBeDefined();
        expect(String(outcome.detaches[0]?.session)).toBe(String(outcome.session));
        expect(server.received.filter((each) => each.method === "attach")).toHaveLength(1);
        expect(Exit.isSuccess(outcome.after)).toBe(true);
    });
});

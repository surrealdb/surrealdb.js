/**
 * A call that was written, withdrawn at its deadline, and answered after all leaves what it made
 * on the server unless the answer is compensated. A `begin` answered late is cancelled, once, by
 * a new call; the caller keeps the timeout it got, and the client is still usable.
 */
import { describe, expect, test } from "bun:test";
import { Uuid } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as TestClock from "effect/testing/TestClock";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { WebSocketTransport } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "./clock.ts";
import { answer, fakeServer } from "./fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";

describe("a written call answered after its deadline", () => {
    test("a begin answered late is cancelled once, and the client is still usable", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const late = new Uuid("0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f71");
        const outcome = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    WebSocketTransport.layer(url, {
                        dial: server.dial,
                        reconnect: Schedule.spaced("1 second"),
                    }),
                );
                const transactions = Context.get(context, Capability.Transactions);
                const transport = Context.get(context, SurrealTransport);
                const begin = yield* Effect.forkScoped(
                    Effect.exit(transactions.begin(undefined, { timeout: "1 second" })),
                );
                yield* settle;
                // Written, and withheld past its deadline.
                expect(server.pending("begin")).toHaveLength(1);
                yield* TestClock.adjust("1 second");
                yield* settle;
                const exit = yield* Fiber.join(begin);
                // The answer comes late, on the same socket.
                answer(server, "begin", late);
                yield* settle;
                const cancels = server.received.filter((each) => each.method === "cancel");
                for (const each of server.pending("cancel")) server.result(each, null);
                yield* settle;
                // The client is still usable.
                const ping = yield* Effect.forkScoped(
                    transport.request({ method: "query", params: ["RETURN 1"] }),
                );
                yield* settle;
                answer(server, "query", [{ status: "OK", result: 1, time: "" }]);
                const after = yield* Effect.exit(Fiber.join(ping));
                yield* settle;
                return { exit, cancels, after, again: server.pending("cancel").length };
            }),
        );
        expect(Exit.isFailure(outcome.exit)).toBe(true);
        const found = Exit.findErrorOption(outcome.exit);
        expect(found._tag === "Some" ? Reflect.get(Object(found.value), "_tag") : "none").toBe(
            "SurrealTimeoutError",
        );
        expect(found._tag === "Some" ? Reflect.get(Object(found.value), "sent") : "none").toBe(
            true,
        );
        expect(outcome.cancels).toHaveLength(1);
        const params = outcome.cancels[0]?.params;
        expect(Array.isArray(params) ? String(params[0]) : undefined).toBe(late.toString());
        expect(server.received.filter((each) => each.method === "begin")).toHaveLength(1);
        expect(outcome.again).toBe(0);
        expect(Exit.isSuccess(outcome.after)).toBe(true);
    });

    test("a late begin answered twice is cancelled once", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const late = new Uuid("0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f72");
        const cancels = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    WebSocketTransport.layer(url, {
                        dial: server.dial,
                        reconnect: Schedule.spaced("1 second"),
                    }),
                );
                const transactions = Context.get(context, Capability.Transactions);
                const begin = yield* Effect.forkScoped(
                    Effect.exit(transactions.begin(undefined, { timeout: "1 second" })),
                );
                yield* settle;
                const [written] = server.pending("begin");
                yield* TestClock.adjust("1 second");
                yield* settle;
                yield* Fiber.join(begin);
                // The same answer comes twice: only one cancel is sent for it.
                if (written !== undefined) {
                    server.result(written, late);
                    server.result(written, late);
                }
                yield* settle;
                for (const each of server.pending("cancel")) server.result(each, null);
                yield* settle;
                return server.received.filter((each) => each.method === "cancel");
            }),
        );
        expect(cancels).toHaveLength(1);
    });

    test("a begin withdrawn before it was written is forgotten: nothing is cancelled", async () => {
        const server = fakeServer({ sockets: () => "manual" });
        const exit = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    WebSocketTransport.layer(url, {
                        dial: server.dial,
                        reconnect: Schedule.spaced("1 hour"),
                    }),
                );
                const transactions = Context.get(context, Capability.Transactions);
                const begin = yield* Effect.forkScoped(
                    Effect.exit(transactions.begin(undefined, { timeout: "1 second" })),
                );
                yield* settle;
                yield* TestClock.adjust("1 second");
                yield* settle;
                return yield* Fiber.join(begin);
            }),
        );
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" ? Reflect.get(Object(found.value), "sent") : "none").toBe(
            false,
        );
        expect(server.received.filter((each) => each.method === "cancel")).toHaveLength(0);
    });

    test("an attach answered late is detached once, on the session it attached", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const outcome = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    WebSocketTransport.layer(url, {
                        dial: server.dial,
                        reconnect: Schedule.spaced("1 second"),
                    }),
                );
                const sessions = Context.get(context, Capability.Sessions);
                // The client's deadline on the call: the attach is withdrawn after it was written.
                const attach = yield* Effect.forkScoped(
                    Effect.exit(Effect.timeout(sessions.attach, "1 second")),
                );
                yield* settle;
                expect(server.pending("attach")).toHaveLength(1);
                yield* TestClock.adjust("1 second");
                yield* settle;
                const exit = yield* Fiber.join(attach);
                answer(server, "attach", null);
                yield* settle;
                const detaches = server.received.filter((each) => each.method === "detach");
                for (const each of server.pending("detach")) server.result(each, null);
                yield* settle;
                return { exit, detaches, again: server.pending("detach").length };
            }),
        );
        expect(Exit.isFailure(outcome.exit)).toBe(true);
        const attached = server.received.filter((each) => each.method === "attach");
        expect(attached).toHaveLength(1);
        expect(outcome.detaches).toHaveLength(1);
        expect(String(Reflect.get(Object(outcome.detaches[0]), "session"))).toBe(
            String(Reflect.get(Object(attached[0]), "session")),
        );
        expect(Reflect.get(Object(attached[0]), "session")).toBeDefined();
        expect(outcome.again).toBe(0);
    });

    // A sign-in withdrawn at its deadline after it was written may have signed the session in as
    // someone else, so the session keeps no identity after it (N03): its ending is unknown.
    test("a sign-in written and withdrawn at its deadline leaves the session no tokens", async () => {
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
                const signin = { method: "signin", params: [{ user: "a", pass: "a" }] } as const;
                const first = yield* Effect.forkScoped(transport.request(signin));
                yield* settle;
                answer(server, "signin", { access: "first", refresh: "kept" });
                yield* Fiber.join(first);
                const before = (yield* transport.session(undefined).current)?.access;
                const second = yield* Effect.forkScoped(
                    Effect.exit(transport.request({ ...signin, timeout: "1 second" })),
                );
                yield* settle;
                // Written, and never answered before its deadline.
                expect(server.pending("signin")).toHaveLength(1);
                yield* TestClock.adjust("1 second");
                yield* settle;
                const exit = yield* Fiber.join(second);
                const after = yield* transport.session(undefined).current;
                return { before, exit, after };
            }),
        );
        expect(outcome.before === undefined ? undefined : Redacted.value(outcome.before)).toBe(
            "first",
        );
        const found = Exit.findErrorOption(outcome.exit);
        expect(found._tag === "Some" ? Reflect.get(Object(found.value), "sent") : "none").toBe(
            true,
        );
        expect(outcome.after?.access).toBeUndefined();
        expect(outcome.after?.refresh).toBeUndefined();
    });
});

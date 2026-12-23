/**
 * Check 5 and decision 22, counted: after the client's scope closes, no fiber the client started
 * is still running.
 *
 * Every fiber reads Effect's fiber runtime metrics service from its context when it is made, and
 * tells it when it starts and when it ends. The test provides its own service, which counts, at
 * the root of the program, so every fiber forked inside it, the client's and the test's, is
 * counted: the transport's supervisor, its reader and heartbeat, the live query's router and the
 * reader of its events. The client is `Surreal.layerWebSocket` over the transport lane's fake
 * server, under a test clock, with a query answered, a live query open and read, and a second
 * session. After the scope closes the count must be zero, however long the clock then runs.
 *
 * The control shows the count sees a fiber left running in a scope that is not the client's.
 */
import { describe, expect, test } from "bun:test";
import { Auth, Surreal, SurrealAuthResolverError, Table } from "@surrealdb/effect";
import { Uuid } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { answer, fakeServer } from "../unit/transport/fake-server.ts";

/** Counts the fibers that started and have not ended. */
const fiberCounter = () => {
    let running = 0;
    let started = 0;
    const service: Metric.FiberRuntimeMetricsService = {
        recordFiberStart: () => {
            running++;
            started++;
        },
        recordFiberEnd: () => {
            running--;
        },
    };
    return { service, running: () => running, started: () => started };
};

/** Lets forked fibers run up to their next wait. */
const settle = Effect.gen(function* () {
    for (let turn = 0; turn < 64; turn++) yield* Effect.yieldNow;
});

const liveId = "0189c2a4-7c34-7000-8000-000000000001";
const person = new Table("person");

/** Runs a program with every fiber it forks counted, on the test clock. */
const counted = <A, E>(
    counter: ReturnType<typeof fiberCounter>,
    program: Effect.Effect<A, E, Scope.Scope>,
) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.provide(
                Effect.provideService(Metric.FiberRuntimeMetrics)(counter.service)(program),
                TestClock.layer(),
            ),
        ),
    );

describe("check 5, counted: no fiber of the client runs after it closes", () => {
    test("control: the count sees a fiber left running in another scope", async () => {
        const counter = fiberCounter();
        const left = await counted(
            counter,
            Effect.gen(function* () {
                const other = yield* Scope.make();
                yield* Effect.forkIn(Effect.never, other);
                yield* settle;
                const running = counter.running();
                yield* Scope.close(other, Exit.void);
                yield* settle;
                return { running, after: counter.running() };
            }),
        );
        expect(left).toEqual({ running: 1, after: 0 });
    });

    test("over WebSocket, with a query, a live query and its reader, and a session: none is left", async () => {
        const counter = fiberCounter();
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        const outcome = await counted(
            counter,
            Effect.gen(function* () {
                const clientScope = yield* Scope.make();
                const building = yield* Effect.forkChild(
                    Layer.buildWithScope(
                        Surreal.layerWebSocket("ws://127.0.0.1:8000/rpc", {
                            transport: { dial: server.dial },
                        }),
                        clientScope,
                    ),
                );
                yield* settle;
                const context = yield* Fiber.join(building);
                const db = Context.get(context, Surreal);

                // A query, answered.
                const query = yield* Effect.forkChild(db.query("RETURN 1"));
                yield* settle;
                answer(server, "query", [{ status: "OK", result: 1, time: "1ms" }]);
                yield* Fiber.join(query);

                // A live query, open, and a reader of its events in a scope of the test's.
                const live = yield* Effect.forkChild(
                    Effect.provide(Scope.provide(db.live(person), clientScope), context),
                );
                yield* settle;
                answer(server, "query", [{ status: "OK", result: new Uuid(liveId), time: "1ms" }]);
                const handle = yield* Fiber.join(live);
                const reader = yield* Effect.forkChild(Effect.exit(Stream.runDrain(handle.events)));

                // A second session, attached.
                const session = yield* Effect.forkChild(
                    Effect.provide(Scope.provide(db.newSession(), clientScope), context),
                );
                yield* settle;
                answer(server, "attach", null);
                yield* settle;
                yield* Fiber.join(session);

                const whileOpen = counter.running();
                const sentBeforeClose = server.received.length;
                // Closing kills the live query and detaches the session: the server answers both.
                const closing = yield* Effect.forkChild(Scope.close(clientScope, Exit.void));
                for (let round = 0; round < 4; round++) {
                    yield* settle;
                    answer(server, "query", [{ status: "OK", result: null, time: "1ms" }]);
                    answer(server, "detach", null);
                }
                yield* Fiber.join(closing);
                yield* settle;
                const sentOnClose = server.received.slice(sentBeforeClose).map((r) => r.method);
                const afterClose = counter.running();
                yield* TestClock.adjust("1 day");
                yield* settle;
                return {
                    whileOpen,
                    afterClose,
                    afterADay: counter.running(),
                    sentOnClose,
                    sentAfterADay: server.received.length - sentBeforeClose - sentOnClose.length,
                    readerEnded: reader.pollUnsafe() !== undefined,
                };
            }),
        );
        // Fibers of the client were running while it was open, so the count sees them.
        expect(outcome.whileOpen).toBeGreaterThan(1);
        expect(outcome.readerEnded).toBe(true);
        expect(outcome.afterClose).toBe(0);
        expect(outcome.afterADay).toBe(0);
        // What closing sent, and nothing after it, with a day on the clock.
        expect(outcome.sentOnClose.toSorted()).toEqual(["detach", "query"]);
        expect(outcome.sentAfterADay).toBe(0);
    });

    test("with a renewal before expiry waiting, and one waiting to try again: none is left", async () => {
        const counter = fiberCounter();
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        /** A JWT whose expiry is `exp` seconds after the test clock's start. */
        const jwt = (exp: number): string => {
            const part = (value: unknown) =>
                btoa(JSON.stringify(value))
                    .replaceAll("+", "-")
                    .replaceAll("/", "_")
                    .replaceAll("=", "");
            return `${part({ alg: "none" })}.${part({ exp })}.signature`;
        };
        let asked = 0;
        // The connection's own session: its renewal fails, and waits to try again. The second
        // session's renewal is still waiting for its time.
        const failing = Effect.suspend(() => {
            asked += 1;
            return asked === 1
                ? Effect.succeed({ username: "root", password: Redacted.make("root") })
                : Effect.fail(new SurrealAuthResolverError({ cause: "the provider is down" }));
        });
        const outcome = await counted(
            counter,
            Effect.gen(function* () {
                const clientScope = yield* Scope.make();
                const building = yield* Effect.forkChild(
                    Layer.buildWithScope(
                        Surreal.layerWebSocket("ws://127.0.0.1:8000/rpc", {
                            auth: Auth.provider(failing),
                            // No heartbeat: the scripted server answers no ping.
                            transport: {
                                dial: server.dial,
                                heartbeat: { interval: 0, timeout: "10 seconds" },
                            },
                        }),
                        clientScope,
                    ),
                );
                yield* settle;
                answer(server, "signin", { access: jwt(120), refresh: null });
                yield* settle;
                const context = yield* Fiber.join(building);
                const db = Context.get(context, Surreal);
                const session = yield* Effect.forkChild(
                    Effect.provide(
                        Scope.provide(
                            db.newSession({
                                auth: Auth.provider(
                                    Effect.succeed({
                                        username: "root",
                                        password: Redacted.make("root"),
                                    }),
                                ),
                            }),
                            clientScope,
                        ),
                        context,
                    ),
                );
                yield* settle;
                answer(server, "attach", null);
                yield* settle;
                answer(server, "signin", { access: jwt(3600), refresh: null });
                yield* settle;
                yield* Fiber.join(session);
                // The root's renewal is due at 60 seconds; it fails, and waits a second.
                yield* TestClock.adjust("60 seconds");
                yield* settle;
                const askedAtRenewal = asked;
                const sentBeforeClose = server.received.length;
                const closing = yield* Effect.forkChild(Scope.close(clientScope, Exit.void));
                for (let round = 0; round < 4; round++) {
                    yield* settle;
                    answer(server, "detach", null);
                }
                yield* Fiber.join(closing);
                yield* settle;
                const sentOnClose = server.received.slice(sentBeforeClose).map((r) => r.method);
                const afterClose = counter.running();
                yield* TestClock.adjust("1 day");
                yield* settle;
                return {
                    askedAtRenewal,
                    afterClose,
                    afterADay: counter.running(),
                    sentOnClose,
                    sentAfterADay: server.received.length - sentBeforeClose - sentOnClose.length,
                    askedAfter: asked,
                };
            }),
        );
        expect(outcome.askedAtRenewal).toBe(2);
        expect(outcome.afterClose).toBe(0);
        expect(outcome.afterADay).toBe(0);
        expect(outcome.sentOnClose).toEqual(["detach"]);
        expect(outcome.sentAfterADay).toBe(0);
        // Nothing of either renewal ran after the close.
        expect(outcome.askedAfter).toBe(2);
    });
});

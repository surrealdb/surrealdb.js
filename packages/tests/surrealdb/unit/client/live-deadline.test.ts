/**
 * One deadline covers a live query's wait for a connection and its registration (decision 19):
 * what the wait left of the request timeout is the registration's own `timeout`, as for
 * `begin`, so `live` cannot wait twice the limit. Under the test clock; a type cannot show how
 * long a wait was.
 */
import { describe, expect, test } from "bun:test";
import { Table } from "@surrealdb/sqon";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { SurrealTimeoutError } from "../../../../sdk/src/errors.ts";
import { liveOn } from "../../../../sdk/src/Live.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import type { ConnectionStatus } from "../../../../sdk/src/transport/Transport.ts";
import { scriptedLive, scriptedTransport, sealedSession } from "./tx-live-fakes.ts";

describe("a live query's registration after a wait for a connection", () => {
    test("after a wait of 600 ms of a 1 s limit, the registration is given 400 ms", async () => {
        const exit = await Effect.runPromise(
            Effect.exit(
                Effect.scoped(
                    Effect.gen(function* () {
                        const status = yield* SubscriptionRef.make<ConnectionStatus>("connecting");
                        // The registration fails at once: only its call is read.
                        const transport = scriptedTransport(
                            () => Effect.fail(new SurrealTimeoutError({ sent: false })),
                            undefined,
                            {
                                current: SubscriptionRef.get(status),
                                changes: SubscriptionRef.changes(status),
                            },
                        );
                        const live = scriptedLive(transport.shape.connection, () => Stream.never);
                        const operations = liveOn({
                            transport: transport.shape,
                            session: sealedSession("s-1"),
                            admit: Effect.void,
                            requestTimeout: "1 second",
                        });
                        return yield* Effect.provide(
                            Effect.gen(function* () {
                                yield* Effect.forkScoped(
                                    Effect.exit(
                                        Effect.scoped(operations.live(new Table("person"))),
                                    ),
                                    { startImmediately: true },
                                );
                                yield* TestClock.adjust("600 millis");
                                const early = transport.calls.length;
                                yield* SubscriptionRef.set(status, "connected");
                                for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow;
                                return { early, calls: transport.calls };
                            }),
                            Layer.merge(
                                Layer.succeed(Capability.Live, live.shape),
                                TestClock.layer(),
                            ),
                        );
                    }),
                ),
            ),
        );
        if (!Exit.isSuccess(exit)) throw new Error("the test itself failed");
        expect(exit.value.early).toBe(0);
        expect(exit.value.calls.map((call) => call.method)).toEqual(["query"]);
        expect(exit.value.calls[0]?.timeout).toEqual(Duration.millis(400));
    });

    test("under withRequestTimeout of 5 s, after a wait of 600 ms, the registration is given 4.4 s (ruling 2)", async () => {
        const exit = await Effect.runPromise(
            Effect.exit(
                Effect.scoped(
                    Effect.gen(function* () {
                        const status = yield* SubscriptionRef.make<ConnectionStatus>("connecting");
                        // The registration fails at once: only its call is read.
                        const transport = scriptedTransport(
                            () => Effect.fail(new SurrealTimeoutError({ sent: false })),
                            undefined,
                            {
                                current: SubscriptionRef.get(status),
                                changes: SubscriptionRef.changes(status),
                            },
                        );
                        const live = scriptedLive(transport.shape.connection, () => Stream.never);
                        const operations = liveOn({
                            transport: transport.shape,
                            session: sealedSession("s-1"),
                            admit: Effect.void,
                            requestTimeout: "1 second",
                        });
                        return yield* Effect.provide(
                            Effect.gen(function* () {
                                yield* Effect.forkScoped(
                                    Effect.exit(
                                        Effect.scoped(operations.live(new Table("person"))).pipe(
                                            Surreal.withRequestTimeout("5 seconds"),
                                        ),
                                    ),
                                    { startImmediately: true },
                                );
                                yield* TestClock.adjust("600 millis");
                                const early = transport.calls.length;
                                yield* SubscriptionRef.set(status, "connected");
                                for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow;
                                return { early, calls: transport.calls };
                            }),
                            Layer.merge(
                                Layer.succeed(Capability.Live, live.shape),
                                TestClock.layer(),
                            ),
                        );
                    }),
                ),
            ),
        );
        if (!Exit.isSuccess(exit)) throw new Error("the test itself failed");
        expect(exit.value.early).toBe(0);
        expect(exit.value.calls.map((call) => call.method)).toEqual(["query"]);
        expect(exit.value.calls[0]?.timeout).toEqual(Duration.millis(4400));
    });
});

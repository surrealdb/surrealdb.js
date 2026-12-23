/**
 * `newSession` is under the request timeout over a transport whose `attach` applies none, an
 * embedded engine's (decision 19): an `attach` still out at the limit fails the call, and a
 * session it attached after all is detached once. Under the test clock.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import type { SessionId } from "../../../../sdk/src/Brand.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { scripted } from "./scripted.ts";

// A session id is sealed: only a transport makes one. This test stands in for an engine.
const sessionId = "00000000-0000-4000-8000-0000000000a1" as SessionId; // type assertion: a scripted engine's session

describe("an attach that outlives the request timeout", () => {
    test.each(["timeout", "interrupt"] as const)(
        "detaches the late session exactly once after %s",
        async (stop) => {
            const script = scripted();
            const attached: Array<SessionId> = [];
            const detached: Array<SessionId> = [];
            // An engine that answers `attach` only after a second.
            const sessions = Layer.succeed(Capability.Sessions, {
                capability: "sessions",
                connection: script.transport.connection,
                attach: Effect.gen(function* () {
                    yield* Effect.sleep("1 second");
                    attached.push(sessionId);
                    return sessionId;
                }),
                detach: (session: SessionId) =>
                    Effect.sync(() => {
                        detached.push(session);
                    }),
            });
            const layer = Surreal.layer({ requestTimeout: "150 millis" }).pipe(
                Layer.provide(Layer.succeed(SurrealTransport, script.transport)),
            );
            const exit = await Effect.runPromiseExit(
                Effect.scoped(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const making = yield* Effect.forkScoped(Effect.scoped(db.newSession()));
                        yield* TestClock.adjust("50 millis");
                        if (stop === "interrupt") yield* Fiber.interrupt(making);
                        else yield* TestClock.adjust("100 millis");
                        const made = yield* Fiber.await(making);
                        const before = [...detached];
                        yield* TestClock.adjust("1 second");
                        return { made, before, after: [...detached] };
                    }).pipe(
                        Effect.provide(
                            Layer.mergeAll(sessions, Layer.provideMerge(layer, TestClock.layer())),
                        ),
                    ),
                ),
            );
            if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
            if (stop === "interrupt") expect(Exit.hasInterrupts(exit.value.made)).toBe(true);
            else
                expect(
                    Exit.isFailure(exit.value.made)
                        ? Exit.findErrorOption(exit.value.made)
                        : undefined,
                ).toMatchObject({
                    value: { _tag: "SurrealTimeoutError", sent: true },
                });
            expect(attached).toEqual([sessionId]);
            expect(exit.value.before).toEqual([]);
            expect(exit.value.after).toEqual([sessionId]);
        },
    );
});

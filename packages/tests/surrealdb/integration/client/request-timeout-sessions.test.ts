/**
 * Ruling 2 of the second review against a real server, for the calls whose deadline is not a
 * plain call's: `newSession`, `fork` and `health` take the limit of `Surreal.withRequestTimeout`
 * in place of the configured one, over WebSocket. The server is paused for a second, as a server
 * that hangs: under the configured half second each call fails with `SurrealTimeoutError`, and
 * under a longer limit it answers once the server runs again.
 *
 * Needs the `surreal` binary. Run from `packages/tests/surrealdb`:
 * `bun test ./integration/client/request-timeout-sessions.test.ts`.
 */
import { afterAll, beforeAll, describe, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import type * as Capability from "../../../../sdk/src/Capability.ts";
import { Auth, Surreal } from "../../../../sdk/src/index.ts";
import { startHookLimit } from "../limits.ts";
import { sessions, testOn } from "../server-version.ts";
import { type Server, start } from "./server.ts";

const root = { username: "root", password: Redacted.make("root") } as const;
const test = testOn(sessions);

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

/**
 * Runs `call` on a connected client while the server is paused for a second, and says how it
 * ended: `answered`, or its error's tag.
 */
const whilePaused = (
    call: (
        db: Surreal["Service"],
    ) => Effect.Effect<unknown, unknown, Capability.Sessions | Scope.Scope>,
) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    server.pause();
                    const running = yield* Effect.forkScoped(Effect.exit(Effect.scoped(call(db))));
                    yield* Effect.sleep("1 second");
                    server.resume();
                    const exit = yield* Fiber.join(running);
                    if (Exit.isSuccess(exit)) return "answered";
                    const found = Exit.findErrorOption(exit);
                    return found._tag === "Some"
                        ? String(Reflect.get(Object(found.value), "_tag"))
                        : "no error";
                }).pipe(Effect.ensuring(Effect.sync(() => server.resume()))),
                Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {
                    auth: Auth.provider(Effect.succeed(root)),
                    requestTimeout: "500 millis",
                }),
            ),
        ),
    );

const longer = Surreal.withRequestTimeout("5 seconds");

describe("withRequestTimeout over newSession, fork and health, against the server", () => {
    test("the configured limit fails a newSession the paused server does not answer", async () => {
        expect(await whilePaused((db) => db.newSession())).toBe("SurrealTimeoutError");
    });

    test("a longer limit lets newSession answer once the server runs again", async () => {
        expect(await whilePaused((db) => longer(db.newSession()))).toBe("answered");
    });

    test("a longer limit lets fork answer once the server runs again", async () => {
        expect(await whilePaused((db) => longer(db.fork))).toBe("answered");
    });

    test("the configured limit fails a health check, and a longer one lets it answer", async () => {
        expect(await whilePaused((db) => db.health)).toBe("SurrealTimeoutError");
        expect(await whilePaused((db) => longer(db.health))).toBe("answered");
    });
});

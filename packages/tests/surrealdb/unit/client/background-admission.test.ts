/**
 * Under a background start, what depends on the server's version is asked only once the call is
 * admitted: before the start ended the version is not known, and a call that asked then would
 * fail as unsupported on a server that supports it. Behaviour of the order of two steps, so a
 * run-time test over a scripted transport.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { AccessToken, RefreshToken, type SessionId } from "../../../../sdk/src/Brand.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { Auth } from "../../../../sdk/src/Session.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { scripted } from "./scripted.ts";

// A session id is sealed: only a transport makes one. This test stands in for a transport.
const sessionId = "00000000-0000-4000-8000-000000000002" as SessionId; // type assertion: a scripted transport's session

const root = { username: "root", password: Redacted.make("secret") };

describe("a background start: the version is asked after admission", () => {
    test("newSession waits for the start, then finds the server supports sessions", async () => {
        let known = false;
        const script = scripted((call) =>
            Effect.sync(() => {
                if (call.method === "signin") known = true;
                return call.method === "signin" ? "t" : null;
            }),
        );
        const transport = { ...script.transport, supports: () => known };
        const sessions = Layer.succeed(Capability.Sessions, {
            capability: "sessions",
            connection: transport.connection,
            attach: Effect.succeed(sessionId),
            detach: () => Effect.void,
        });
        const layer = Surreal.layer({
            auth: Auth.provider(Effect.succeed(root)),
            startup: "background",
        }).pipe(Layer.provide(Layer.succeed(SurrealTransport, transport)));
        const exit = await Effect.runPromiseExit(
            Effect.provide(
                Effect.scoped(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        yield* db.newSession();
                    }),
                ).pipe(Effect.provide(sessions)),
                layer,
            ),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(script.calls.map((call) => call.method)).toEqual(["signin"]);
    });

    test("a call that needs a feature sends no version before the start, and none after it", async () => {
        let known = false;
        const script = scripted((call) =>
            Effect.sync(() => {
                if (call.method === "signin") known = true;
                return call.method === "signin" ? "t" : null;
            }),
        );
        const transport = { ...script.transport, supports: () => known };
        const layer = Surreal.layer({
            auth: Auth.provider(Effect.succeed(root)),
            startup: "background",
        }).pipe(Layer.provide(Layer.succeed(SurrealTransport, transport)));
        const exit = await Effect.runPromiseExit(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.revoke({
                        access: AccessToken(Redacted.make("a")),
                        refresh: RefreshToken(Redacted.make("r")),
                    });
                }),
                layer,
            ),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(script.calls.map((call) => call.method)).toEqual(["signin", "revoke"]);
    });
});

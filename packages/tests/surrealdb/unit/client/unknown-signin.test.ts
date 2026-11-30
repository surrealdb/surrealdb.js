/**
 * A sign-in, a sign-up or an `authenticate` written with no answer may have changed who the
 * session is: the session keeps no identity after it, and a fork hands on none rather than the
 * earlier one. Behaviour of a failure, so a run-time test over a scripted transport.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { AccessToken, type SessionId } from "../../../../sdk/src/Brand.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { SurrealTimeoutError } from "../../../../sdk/src/errors.ts";
import { Auth } from "../../../../sdk/src/Session.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { ok, scripted } from "./scripted.ts";

// A session id is sealed: only a transport makes one. This test stands in for a transport.
const sessionId = "00000000-0000-4000-8000-000000000003" as SessionId; // type assertion: a scripted transport's session

const earlier = AccessToken(Redacted.make("token-a"));
const root = { username: "root", password: Redacted.make("secret") };

describe("an identity call whose outcome is unknown", () => {
    for (const method of ["signin", "authenticate"] as const) {
        test(`after ${method} timed out as sent, no identity is kept or handed to a fork`, async () => {
            const script = scripted((call) =>
                // The start's own `authenticate`, with the earlier token, is answered.
                call.method === method && call.params[0] !== "token-a"
                    ? Effect.fail(new SurrealTimeoutError({ sent: true }))
                    : Effect.succeed([ok(null)]),
            );
            const sessions = Layer.succeed(Capability.Sessions, {
                capability: "sessions",
                connection: script.transport.connection,
                attach: Effect.succeed(sessionId),
                detach: () => Effect.void,
            });
            const layer = Surreal.layer({ auth: Auth.token(earlier) }).pipe(
                Layer.provide(Layer.succeed(SurrealTransport, script.transport)),
            );
            const exit = await Effect.runPromiseExit(
                Effect.provide(
                    Effect.scoped(
                        Effect.gen(function* () {
                            const db = yield* Surreal;
                            const failed = yield* Effect.exit(
                                method === "signin"
                                    ? db.signin(root)
                                    : db.authenticate(AccessToken(Redacted.make("token-b"))),
                            );
                            const shown = yield* db.accessToken;
                            const before = script.calls.length;
                            yield* db.fork;
                            return { failed, shown, forked: script.calls.slice(before) };
                        }),
                    ).pipe(Effect.provide(sessions)),
                    layer,
                ),
            );
            if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
            expect(Exit.isFailure(exit.value.failed)).toBe(true);
            expect(exit.value.shown).toBeUndefined();
            expect(exit.value.forked.map((call) => call.method)).not.toContain("authenticate");
        });
    }
});

/**
 * `closed` (2.2.2's `SurrealSession#isValid`, inverted): a session made by `newSession` is open
 * in its scope, and once the scope closes it is detached: `closed` is `true` and a later call is
 * refused before anything is sent.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import type { SessionId } from "../../../../sdk/src/Brand.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import {
    type Call,
    SurrealTransport,
    type TransportShape,
} from "../../../../sdk/src/transport/Transport.ts";
import { scripted } from "../client/scripted.ts";

// A session id is sealed: only a transport makes one. This test stands in for a transport.
const sessionId = "00000000-0000-4000-8000-0000000000b1" as SessionId; // type assertion: a scripted transport's session

const sessionsOf = (transport: TransportShape) =>
    Layer.succeed(Capability.Sessions, {
        capability: "sessions",
        connection: transport.connection,
        attach: Effect.as(
            Effect.orDie(transport.request({ method: "attach", params: [], session: sessionId })),
            sessionId,
        ),
        detach: () => Effect.void,
    });

describe("a session's scope", () => {
    test("closed is false in its scope and true after it, and a later call sends nothing", async () => {
        const script = scripted((_: Call) => Effect.succeed(null));
        const layer = Surreal.layer({}).pipe(
            Layer.provide(Layer.succeed(SurrealTransport, script.transport)),
        );
        const exit = await Effect.runPromiseExit(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const scope = yield* Scope.make();
                    const kept = yield* Scope.provide(scope)(db.newSession());
                    const before = yield* kept.closed;
                    yield* Scope.close(scope, Exit.void);
                    const after = yield* kept.closed;
                    const sent = script.calls.length;
                    const late = yield* Effect.exit(kept.query("RETURN 1"));
                    return { before, after, late, more: script.calls.length - sent };
                }).pipe(Effect.provide(sessionsOf(script.transport))),
                layer,
            ),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(exit.value.before).toBe(false);
        expect(exit.value.after).toBe(true);
        expect(Exit.isFailure(exit.value.late)).toBe(true);
        expect(exit.value.more).toBe(0);
    });
});

/**
 * A background start includes the transport's readiness, and `startup` answers nothing.
 *
 * A type cannot show either: `Effect<Fiber>` is assignable to `Effect<void>`, and which effects
 * the start runs is behaviour, so both are run-time tests over a scripted transport.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { Namespace } from "../../../../sdk/src/Brand.ts";
import { SurrealConnectError } from "../../../../sdk/src/errors.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { ok, scripted } from "./scripted.ts";

const errorOf = <A, E>(exit: Exit.Exit<A, E>) => {
    if (Exit.isSuccess(exit)) throw new Error("expected a failure");
    const found = Cause.findErrorOption(exit.cause);
    if (found._tag === "None") throw new Error(Cause.pretty(exit.cause));
    return found.value;
};

describe("a background start includes the transport's readiness", () => {
    test("readiness fails: startup fails with that error, and no later call is sent", async () => {
        const refused = new SurrealConnectError({ attempts: 3, cause: "refused" });
        const script = scripted(() => Effect.succeed([ok(1)]));
        const transport = { ...script.transport, ready: Effect.fail(refused) };
        // No namespace, database or auth: the start has no call of its own.
        const layer = Surreal.layer({ startup: "background" }).pipe(
            Layer.provide(Layer.succeed(SurrealTransport, transport)),
        );
        const exit = await Effect.runPromiseExit(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const started = yield* Effect.exit(db.startup);
                    const query = yield* Effect.exit(db.query("UPSERT counter:1 SET n += 1"));
                    const status = yield* db.status.current;
                    return { started, query, status };
                }),
                layer,
            ),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(errorOf(exit.value.started)).toBe(refused);
        expect(errorOf(exit.value.query)).toMatchObject({
            _tag: "SurrealConnectionUnavailableError",
            reason: "startup-failed",
            cause: refused,
        });
        expect(exit.value.status).toBe("closed");
        expect(script.calls).toEqual([]);
    });

    test("startup answers undefined, over a transport that reports restores", async () => {
        const script = scripted();
        const transport = { ...script.transport, restores: Stream.never };
        for (const startup of ["background", "connected"] as const) {
            const exit = await Effect.runPromiseExit(
                Effect.provide(
                    Effect.gen(function* () {
                        return yield* (yield* Surreal).startup;
                    }),
                    Surreal.layer({ startup, namespace: Namespace("app") }).pipe(
                        Layer.provide(Layer.succeed(SurrealTransport, transport)),
                    ),
                ),
            );
            if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
            expect(exit.value).toBeUndefined();
        }
    });
});

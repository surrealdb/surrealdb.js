/**
 * `Surreal.layer({ requestTimeout })` bounds every call and `health` over a transport
 * that ignores a call's `timeout`, and a transport that applies the timeout still answers for
 * itself. Under the test clock; a type cannot show when a call ends.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { SurrealTimeoutError } from "../../../../sdk/src/errors.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { SurrealTransport, type TransportShape } from "../../../../sdk/src/transport/Transport.ts";
import { scripted } from "./scripted.ts";

const errorOf = <A, E>(exit: Exit.Exit<A, E>) => {
    if (Exit.isSuccess(exit)) throw new Error("expected a failure");
    const found = Cause.findErrorOption(exit.cause);
    if (found._tag === "None") throw new Error(Cause.pretty(exit.cause));
    return found.value;
};

/** Runs `pick(db)` under the test clock, and reads it just before and at one second. */
const atTheLimit = async <E>(
    transport: TransportShape,
    pick: (db: Surreal["Service"]) => Effect.Effect<unknown, E>,
) => {
    const layer = Surreal.layer({ requestTimeout: "1 second" }).pipe(
        Layer.provide(Layer.succeed(SurrealTransport, transport)),
    );
    const exit = await Effect.runPromiseExit(
        Effect.scoped(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const call = yield* Effect.forkScoped(Effect.exit(pick(db)));
                yield* TestClock.adjust("999 millis");
                const early = call.pollUnsafe();
                yield* TestClock.adjust("1 millis");
                return { early, settled: yield* Fiber.join(call) };
            }).pipe(Effect.provide(Layer.provideMerge(layer, TestClock.layer()))),
        ),
    );
    if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
    return exit.value;
};

describe("the client's limit over a transport that ignores a call's timeout", () => {
    test("a query the transport never answers fails at the limit, as maybe sent", async () => {
        const script = scripted(() => Effect.never);
        const { early, settled } = await atTheLimit(script.transport, (db) => db.query("RETURN 1"));
        expect(early).toBeUndefined();
        const error = errorOf(settled);
        expect(error).toBeInstanceOf(SurrealTimeoutError);
        expect(error).toMatchObject({ sent: true });
        expect(script.calls.map((call) => call.method)).toEqual(["query"]);
        expect(script.calls[0]?.timeout).toEqual(Duration.seconds(1));
    });

    test("health the transport never answers fails at the limit", async () => {
        const transport = { ...scripted().transport, health: Effect.never };
        const { early, settled } = await atTheLimit(transport, (db) => db.health);
        expect(early).toBeUndefined();
        expect(errorOf(settled)).toMatchObject({ _tag: "SurrealTimeoutError", sent: true });
    });

    test("a transport that applies the timeout answers for itself at the limit", async () => {
        const own = new SurrealTimeoutError({ sent: false });
        const script = scripted();
        const transport: TransportShape = {
            ...script.transport,
            request: (call) =>
                Effect.andThen(Effect.sleep(call.timeout ?? "1 hour"), Effect.fail(own)),
        };
        const { settled } = await atTheLimit(transport, (db) => db.query("RETURN 1"));
        expect(errorOf(settled)).toBe(own);
    });
});

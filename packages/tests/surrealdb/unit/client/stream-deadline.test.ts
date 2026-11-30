/**
 * `Surreal.layer({ requestTimeout })` bounds a streamed query as it bounds a plain call
 * (decision 19): the stream's call carries the limit as its `timeout`, and a stream the
 * transport never ends fails at the limit, as maybe sent. Under the test clock; a type cannot
 * show when a stream ends.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { SurrealTimeoutError } from "../../../../sdk/src/errors.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import {
    type Call,
    type StreamingShape,
    SurrealTransport,
} from "../../../../sdk/src/transport/Transport.ts";
import { scripted } from "./scripted.ts";

const errorOf = <A, E>(exit: Exit.Exit<A, E>) => {
    if (Exit.isSuccess(exit)) throw new Error("expected a failure");
    const found = Cause.findErrorOption(exit.cause);
    if (found._tag === "None") throw new Error(Cause.pretty(exit.cause));
    return found.value;
};

/** Runs `pick(db)` over a stream that never ends, and reads it just before and at one second. */
const atTheLimit = async <E>(
    pick: (db: Surreal["Service"]) => Stream.Stream<unknown, E, Capability.Streaming>,
) => {
    const script = scripted();
    const streamed: Array<Call> = [];
    const streaming: StreamingShape = {
        capability: "streaming",
        connection: script.transport.connection,
        stream: (call: Call) => {
            streamed.push(call);
            return Stream.never;
        },
    };
    const layer = Surreal.layer({ requestTimeout: "1 second" }).pipe(
        Layer.provideMerge(
            Layer.merge(
                Layer.succeed(SurrealTransport, script.transport),
                Layer.succeed(Capability.Streaming, streaming),
            ),
        ),
    );
    const exit = await Effect.runPromiseExit(
        Effect.scoped(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const run = yield* Effect.forkScoped(Effect.exit(Stream.runDrain(pick(db))));
                yield* TestClock.adjust("999 millis");
                const early = run.pollUnsafe();
                yield* TestClock.adjust("1 millis");
                return { early, settled: yield* Fiber.join(run) };
            }).pipe(Effect.provide(Layer.provideMerge(layer, TestClock.layer()))),
        ),
    );
    if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
    return { ...exit.value, streamed };
};

describe("the client's limit over a streamed query", () => {
    test("queryStream the transport never ends fails at the limit, as maybe sent", async () => {
        const { early, settled, streamed } = await atTheLimit((db) => db.queryStream("RETURN 1"));
        expect(early).toBeUndefined();
        const error = errorOf(settled);
        expect(error).toBeInstanceOf(SurrealTimeoutError);
        expect(error).toMatchObject({ sent: true });
        expect(streamed.map((call) => call.timeout)).toEqual([Duration.seconds(1)]);
    });

    test("queryRows the transport never ends fails at the limit, as maybe sent", async () => {
        const { early, settled, streamed } = await atTheLimit((db) => db.queryRows("RETURN 1"));
        expect(early).toBeUndefined();
        const error = errorOf(settled);
        expect(error).toBeInstanceOf(SurrealTimeoutError);
        expect(error).toMatchObject({ sent: true });
        expect(streamed.map((call) => call.timeout)).toEqual([Duration.seconds(1)]);
    });
});

/**
 * The reader of the transport's restore reports subscribes before the client is handed out: a
 * report published at once after the start is kept, not lost. When a fiber first runs is
 * behaviour, so a run-time test over a scripted transport.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import {
    type Restored,
    SurrealTransport,
    type TransportShape,
} from "../../../../sdk/src/transport/Transport.ts";
import { scripted } from "./scripted.ts";

describe("the restore reader starts with the client", () => {
    test("a report published as soon as the client is built is kept", async () => {
        const reports = Effect.runSync(PubSub.unbounded<Restored>());
        const transport: TransportShape = {
            ...scripted().transport,
            restores: Stream.fromPubSub(reports),
        };
        const report: Restored = {
            session: undefined,
            authentication: "unauthenticated",
            refusals: [],
        };
        const exit = await Effect.runPromiseExit(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* PubSub.publish(reports, report);
                    for (let turn = 0; turn < 16; turn++) yield* Effect.yieldNow;
                    return yield* db.status.restored.current;
                }),
                Surreal.layer().pipe(Layer.provide(Layer.succeed(SurrealTransport, transport))),
            ),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(exit.value).toEqual([report]);
    });
});

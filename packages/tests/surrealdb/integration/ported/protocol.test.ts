/**
 * Ported from 2.x `integration/protocol/websocket.test.ts` and `integration/protocol/http.test.ts`,
 * over each of the two. The connection's status is a value to read and a stream to watch
 * (decision 35), in place of 2.x's status events. A layer whose address does not answer fails
 * with `SurrealConnectError` once its reconnect schedule gives up (decision 23).
 *
 * The reconnect test stops its server and starts it again, so it runs one of its own, which
 * keeps its data on disk across the restart, rather than the server every other test shares.
 */
import { expect } from "bun:test";
import { Surreal } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { committedLayers } from "../../conformance/layers.ts";
import { clientOf, run, suite, Target } from "../harness.ts";
import { unusedPort } from "../harness-host.ts";

const statusUntilClosed = (db: Surreal["Service"]) =>
    Stream.runCollect(Stream.takeUntil(db.status.changes, (status) => status === "closed"));

run(
    suite({
        name: "protocol",
        targets: ["ws", "http"],
        tests: [
            {
                name: "execute query",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const [result] = yield* db.query("INFO FOR ROOT");
                    expect(typeof result).toBe("object");
                }),
            },
            {
                name: "status: connected while the client is open, then closed",
                run: Effect.gen(function* () {
                    const target = yield* Target;
                    const scope = yield* Scope.make();
                    const context = yield* Layer.buildWithScope(clientOf(target, {}), scope);
                    const db = yield* Effect.provide(
                        Effect.gen(function* () {
                            return yield* Surreal;
                        }),
                        context,
                    );
                    const watching = yield* Effect.forkChild(statusUntilClosed(db));
                    yield* Effect.yieldNow;
                    yield* Scope.close(scope, Exit.void);
                    const seen = [...(yield* Fiber.join(watching))];
                    expect(seen[0]).toBe("connected");
                    expect(seen.at(-1)).toBe("closed");
                }),
            },
            {
                name: "connection unavailable: an address that does not answer fails the layer",
                run: Effect.gen(function* () {
                    const target = yield* Target;
                    if (committedLayers === undefined) return;
                    const port = yield* Effect.promise(unusedPort);
                    const layer =
                        target.name === "ws"
                            ? committedLayers.layerWebSocket(`ws://127.0.0.1:${port}/rpc`, {
                                  reconnect: Schedule.recurs(0),
                              })
                            : committedLayers.layerHttp(`http://127.0.0.1:${port}/rpc`);
                    const exit = yield* Effect.exit(Effect.scoped(Layer.build(layer)));
                    const error = Exit.findErrorOption(exit);
                    expect(error._tag === "Some" && error.value._tag).toBe("SurrealConnectError");
                }),
            },
        ],
    }),
);

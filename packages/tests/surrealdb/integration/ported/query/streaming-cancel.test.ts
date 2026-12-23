/**
 * Ported from 2.x `integration/query/streaming-cancel.test.ts`. Abandoning a streamed query has
 * to reach the server, or it carries on running a query nobody is waiting for. What is checked
 * is the wire: that a `query_cancel` is sent (decision 20). The caller seeing its own stream end
 * proves nothing about that, as the SDK stops waiting either way.
 *
 * The socket is the global `WebSocket` with its `send` recorded, given to the transport's layer
 * as its `dial`. Only a streamed query is told to stop: a `query` that is interrupted is
 * abandoned, and the server carries on (decision 20), so 2.x's `collect()` case has no 3.0 form.
 */
import { expect } from "bun:test";
import { Surreal, type WebSocketOptions, WebSocketTransport } from "@surrealdb/effect";
import { CborCodec } from "@surrealdb/sqon";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { namespace, root, run, suite, Target } from "../../harness.ts";
import { streaming } from "../../server-version.ts";

/** A dial that records the method of every request written to the socket. */
const recording = () => {
    const sent: Array<string> = [];
    const codec = new CborCodec({});
    const dial: NonNullable<WebSocketOptions["dial"]> = (url, offer) => {
        const socket = new WebSocket(url, [...offer]);
        const send = socket.send.bind(socket);
        socket.send = (data) => {
            if (data instanceof ArrayBuffer) {
                const request: unknown = codec.decode(new Uint8Array(data));
                if (typeof request === "object" && request !== null && "method" in request) {
                    sent.push(String(request.method));
                }
            }
            send(data);
        };
        return socket;
    };
    return { sent, dial };
};

run(
    suite({
        name: "abandoning a streamed query",
        targets: ["ws"],
        tests: [
            {
                name: "is cancelled on the server, read by queryRows",
                server: streaming,
                run: Effect.gen(function* () {
                    const target = yield* Target;
                    if (target.server === undefined) return;
                    const { sent, dial } = recording();
                    const client = Layer.provideMerge(
                        Surreal.layer({ namespace, database: target.database, auth: root }),
                        WebSocketTransport.layer(target.server.ws, { dial }),
                    );
                    yield* Effect.scoped(
                        Effect.provide(
                            Effect.gen(function* () {
                                const db = yield* Surreal;
                                sent.length = 0;
                                const started = performance.now();
                                const exit = yield* Effect.exit(
                                    Effect.timeout(
                                        Stream.runDrain(db.queryRows("RETURN sleep(20s)")),
                                        300,
                                    ),
                                );
                                const took = performance.now() - started;
                                const error = Exit.findErrorOption(exit);
                                expect(
                                    error._tag === "Some" && Cause.isTimeoutError(error.value),
                                ).toBe(true);
                                expect(took).toBeLessThan(3000);
                                // Cancelling is asked of the server a moment after the caller is told.
                                yield* Effect.sleep(300);
                                expect(sent).toContain("query_stream");
                                expect(sent).toContain("query_cancel");
                                expect(yield* db.query("RETURN 1")).toStrictEqual([1]);
                            }),
                            client,
                        ),
                    );
                }),
            },
        ],
    }),
);

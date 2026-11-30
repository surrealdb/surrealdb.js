/**
 * Ported from 2.x `integration/protocol/websocket.test.ts` and `integration/protocol/http.test.ts`,
 * over each of the two. The connection's status is a value to read and a stream to watch
 * (decision 35), in place of 2.x's status events. A layer whose address does not answer fails
 * with `SurrealConnectError` once its reconnect schedule gives up (decision 23).
 *
 * The reconnect test stops its server and starts it again, so it runs one of its own, which
 * keeps its data on disk across the restart, rather than the server every other test shares.
 */
import { afterAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import getPort from "get-port";
import { Database, Namespace, Surreal } from "surrealdb";
import { committedLayers } from "../../conformance/layers.ts";
import { clientOf, root, run, suite, Target } from "../harness.ts";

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
                    const port = yield* Effect.promise(() => getPort());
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

// ---------------------------------------------------------------------------------------------
// A server of its own, for the reconnect test
// ---------------------------------------------------------------------------------------------

const folders: Array<string> = [];
const processes: Array<Subprocess> = [];
afterAll(() => {
    for (const each of processes) each.kill();
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

/** Starts `surreal` on `port`, keeping its data in `folder`, and waits for it to answer. */
const startOn = (port: number, folder: string) =>
    Effect.promise(async () => {
        const child = Bun.spawn(
            [
                process.env.SURREAL_EXECUTABLE_PATH ?? "surreal",
                "start",
                "--user",
                "root",
                "--pass",
                "root",
                "--bind",
                `127.0.0.1:${port}`,
                `surrealkv://${join(folder, "data")}`,
            ],
            { stdout: "ignore", stderr: "ignore" },
        );
        processes.push(child);
        for (let attempt = 0; attempt < 100; attempt++) {
            const answer = await fetch(`http://127.0.0.1:${port}/health`).catch(() => undefined);
            if (answer?.ok) return child;
            await Bun.sleep(100);
        }
        throw new Error(`surreal did not answer on port ${port}`);
    });

const stop = (child: Subprocess) =>
    Effect.promise(async () => {
        child.kill();
        await child.exited;
    });

run(
    suite({
        name: "protocol, with a server of its own",
        targets: ["ws"],
        tests: [
            {
                name: "reconnect on disconnect: the client reconnects, and its session is restored",
                server: {
                    from: "3.0.0",
                    reason: "3.0.0-alpha does not yet restore a session's variables after a reconnect to a 2.x server",
                },
                run: Effect.gen(function* () {
                    if (committedLayers === undefined) return;
                    const folder = mkdtempSync(join(tmpdir(), "surreal-reconnect-"));
                    folders.push(folder);
                    const port = yield* Effect.promise(() => getPort());
                    const first = yield* startOn(port, folder);
                    const namespace = Namespace("reconnect");
                    const database = Database("reconnect");
                    // Defined once, and kept on disk across the restart.
                    yield* Effect.scoped(
                        Effect.provide(
                            Effect.gen(function* () {
                                const db = yield* Surreal;
                                yield* db.query(
                                    "DEFINE NAMESPACE reconnect; USE NS reconnect; DEFINE DATABASE reconnect",
                                );
                            }),
                            committedLayers.layerHttp(`http://127.0.0.1:${port}/rpc`, {
                                auth: root,
                            }),
                        ),
                    );
                    const client = committedLayers.layerWebSocket(`ws://127.0.0.1:${port}/rpc`, {
                        namespace,
                        database,
                        auth: root,
                        reconnect: Schedule.spaced(100),
                    });
                    yield* Effect.scoped(
                        Effect.provide(
                            Effect.gen(function* () {
                                const db = yield* Surreal;
                                yield* db.set("kept", "across the restart");
                                const watching = yield* Effect.forkChild(
                                    Stream.runCollect(
                                        Stream.takeUntil(
                                            Stream.drop(db.status.changes, 1),
                                            (status) => status === "connected",
                                        ),
                                    ),
                                );
                                yield* Effect.yieldNow;
                                yield* stop(first);
                                yield* startOn(port, folder);
                                const seen = [...(yield* Fiber.join(watching))];
                                expect(seen).toContain("reconnecting");
                                expect(seen.at(-1)).toBe("connected");
                                // The session was restored: its selection and its variable.
                                expect(
                                    yield* db.query("RETURN [session::ns(), session::db(), $kept]"),
                                ).toStrictEqual([["reconnect", "reconnect", "across the restart"]]);
                            }),
                            client,
                        ),
                    );
                }),
            },
        ],
    }),
);

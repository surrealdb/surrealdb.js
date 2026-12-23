import { afterAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database, Namespace, Surreal } from "@surrealdb/effect";
import type { Subprocess } from "bun";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import getPort from "get-port";
import { committedLayers } from "../../conformance/layers.ts";
import { root, run, suite } from "../harness.ts";

// ---------------------------------------------------------------------------------------------
// A server of its own, for the reconnect test
// ---------------------------------------------------------------------------------------------

const folders: Array<string> = [];
const processes: Array<Subprocess> = [];
afterAll(async () => {
    for (const each of processes) each.kill();
    // The disk-backed server may still flush tables after receiving its stop signal.
    await Promise.all(processes.map((each) => each.exited));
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

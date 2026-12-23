/**
 * `NodeEngine.layer` against the addon's engine, in memory and on disk. No server, no network.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    RecordId,
    SurrealCallTerminatedError,
    SurrealConnectError,
    SurrealTransport,
    Table,
} from "@surrealdb/effect";
import { SurrealClient } from "@surrealdb/effect/promise";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import nodePackage from "../../../../node/package.json";
import { acquireSupervised } from "../../../../node/src-ts/acquire.ts";
import { engineVersion, NodeEngine, ownedNodeStorage } from "../../../../node/src-ts/index.ts";
import { against, engineSuite } from "./suite.ts";

engineSuite(
    "NodeEngine.layer",
    () => NodeEngine.layer({ storage: "memory" }),
    () => NodeEngine.layer({ storage: "memory", engine: { defaults: false } }),
);

describe("NodeEngine", () => {
    test("reports the version of SurrealDB the addon embeds", async () => {
        const version = await Effect.runPromise(NodeEngine.version);
        expect(version).toMatch(/^\d+\.\d+\.\d+/);
    });

    // Ported from 2.x `integration/engine-version.test.ts`: `engineVersion()` is `NodeEngine.version`.
    test("reports the engine this repository is tested against", async () => {
        const version = await Effect.runPromise(NodeEngine.version);
        expect(version).toBe(nodePackage.devDependencies["@surrealdb/node-native"]);
    });

    test("engineVersion() gives the version NodeEngine.version gives, with no Effect", async () => {
        expect(engineVersion()).toBe(await Effect.runPromise(NodeEngine.version));
    });

    test("frees a file-backed store when the layer closes, so it opens again with its data", async () => {
        const directory = mkdtempSync(join(tmpdir(), "surrealdb-node-"));
        try {
            const layer = () => NodeEngine.layer({ storage: `surrealkv://${directory}` });
            const call = (text: string) =>
                Effect.flatMap(SurrealTransport, (transport) =>
                    Effect.andThen(
                        transport.request({ method: "use", params: ["main", "main"] }),
                        transport.request({ method: "query", params: [text] }),
                    ),
                );
            await against(layer(), call("CREATE kept:1"));
            const answer = await against(layer(), call("SELECT VALUE id FROM kept"));
            expect(answer).toMatchObject([{ result: [new RecordId("kept", 1)] }]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    test("a negative release deadline fails without opening storage", async () => {
        const owner = await Effect.runPromise(
            Effect.scoped(ownedNodeStorage({ storage: "memory" })),
        );
        const error = await Effect.runPromise(Effect.flip(owner.awaitReleased(-1)));
        expect(error).toMatchObject({ _tag: "NodeStorageReleaseError", reason: "invalid-timeout" });
    });

    test("closing the client scope cannot hand a released engine to the caller", async () => {
        await Effect.runPromise(
            Effect.gen(function* () {
                for (const alreadyClosed of [true, false]) {
                    const startup = yield* Scope.make();
                    const client = yield* Scope.make();
                    if (alreadyClosed) yield* Scope.close(client, Exit.void);
                    const pending = yield* Deferred.make<object>();
                    const opening = yield* Deferred.make<void>();
                    const released: object[] = [];
                    const task = yield* Effect.forkChild(
                        Scope.provide(
                            acquireSupervised(
                                Effect.andThen(
                                    Deferred.succeed(opening, undefined),
                                    Deferred.await(pending),
                                ),
                                startup,
                                (resource) =>
                                    Effect.sync(() => {
                                        released.push(resource);
                                    }),
                            ),
                            client,
                        ),
                    );
                    if (!alreadyClosed) {
                        yield* Deferred.await(opening);
                        yield* Scope.close(client, Exit.void);
                    }
                    for (let i = 0; i < 32; i++) yield* Effect.yieldNow;
                    const ended = task.pollUnsafe();
                    const resource = {};
                    yield* Deferred.succeed(pending, resource);
                    yield* Scope.close(startup, Exit.void);
                    const result = yield* Fiber.await(task);
                    expect(Exit.isSuccess(result)).toBe(false);
                    expect(ended).toBeDefined();
                    expect(released).toEqual(alreadyClosed ? [] : [resource]);
                }
            }),
        );
    });

    test("an interrupted client leaves the late acquisition with its supervisor", async () => {
        await Effect.runPromise(
            Effect.gen(function* () {
                for (const success of [true, false]) {
                    const startup = yield* Scope.make();
                    const pending = yield* Deferred.make<object, string>();
                    const opening = yield* Deferred.make<void>();
                    const held = Effect.andThen(
                        Deferred.succeed(opening, undefined),
                        Deferred.await(pending),
                    );
                    const released: object[] = [];
                    const acquire = acquireSupervised(held, startup, (resource) =>
                        Effect.sync(() => {
                            released.push(resource);
                        }),
                    );
                    const task = yield* Effect.forkChild(Effect.scoped(acquire));
                    yield* Deferred.await(opening);
                    yield* Fiber.interrupt(task);
                    expect(Exit.hasInterrupts(yield* Fiber.await(task))).toBe(true);
                    expect(released).toEqual([]);
                    const resource = {};
                    if (success) yield* Deferred.succeed(pending, resource);
                    else yield* Deferred.fail(pending, "refused");
                    yield* Scope.close(startup, Exit.void);
                    expect(released.length).toBe(success ? 1 : 0);
                    if (success) expect(released[0]).toBe(resource);
                }
            }),
        );
    });

    test("an open that wins the race is released by the client exactly once", async () => {
        await Effect.runPromise(
            Effect.gen(function* () {
                const startup = yield* Scope.make();
                const client = yield* Scope.make();
                const resource = {};
                let releases = 0;
                const acquired = yield* Scope.provide(
                    acquireSupervised(Effect.succeed(resource), startup, () =>
                        Effect.sync(() => {
                            releases++;
                        }),
                    ),
                    client,
                );
                expect(acquired).toBe(resource);
                yield* Scope.close(startup, Exit.void);
                expect(releases).toBe(0);
                yield* Scope.close(client, Exit.void);
                expect(releases).toBe(1);
            }),
        );
    });

    test("an observer cannot be its own supervisor or start work after supervisor close", async () => {
        await Effect.runPromise(
            Effect.gen(function* () {
                const ended = yield* Scope.make();
                yield* Scope.close(ended, Exit.void);
                for (const closed of [false, true]) {
                    const scope = yield* Scope.make();
                    const owner = yield* Scope.provide(
                        ownedNodeStorage({ storage: "memory" }, closed ? ended : scope),
                        scope,
                    );
                    const refusal = yield* Effect.flip(Effect.scoped(Layer.build(owner.layer)));
                    expect(refusal.attempts).toBe(0);
                    expect((yield* Effect.flip(owner.awaitReleased("1 second"))).reason).toBe(
                        "not-opened",
                    );
                    yield* Scope.close(scope, Exit.void);
                }
            }),
        );
    });

    test("a storage owner confirms release before a directory is reused", async () => {
        const directory = mkdtempSync(join(tmpdir(), "surrealdb-owner-"));
        const storage = `surrealkv://${directory}` as const;
        const scope = await Effect.runPromise(Scope.make());
        const owner = await Effect.runPromise(Scope.provide(ownedNodeStorage({ storage }), scope));
        try {
            const first = await Effect.runPromise(
                Effect.scoped(
                    Effect.gen(function* () {
                        const transport = Context.get(
                            yield* Layer.build(owner.layer),
                            SurrealTransport,
                        );
                        yield* transport.request({ method: "use", params: ["main", "main"] });
                        yield* transport.request({ method: "query", params: ["CREATE kept:1"] });
                        const waiting = yield* Effect.forkChild(owner.awaitReleased("5 seconds"));
                        yield* Effect.yieldNow;
                        yield* Fiber.interrupt(waiting);
                        expect(Exit.hasInterrupts(yield* Fiber.await(waiting))).toBe(true);
                        const duplicate = yield* Effect.flip(
                            Effect.scoped(Layer.build(owner.layer)),
                        );
                        expect(duplicate).toBeInstanceOf(SurrealConnectError);
                        return yield* Effect.flip(owner.awaitReleased("10 millis"));
                    }),
                ),
            );
            expect(first).toMatchObject({ _tag: "NodeStorageReleaseError", reason: "pending" });
            await Effect.runPromise(owner.awaitReleased("5 seconds"));
            await Effect.runPromise(owner.awaitReleased("5 seconds"));
            const duplicate = await Effect.runPromise(
                Effect.flip(Effect.scoped(Layer.build(owner.layer))),
            );
            expect(duplicate).toBeInstanceOf(SurrealConnectError);
            await Effect.runPromise(owner.awaitReleased("5 seconds"));
            const answer = await against(
                NodeEngine.layer({ storage }),
                Effect.gen(function* () {
                    const transport = yield* SurrealTransport;
                    yield* transport.request({ method: "use", params: ["main", "main"] });
                    return yield* transport.request({
                        method: "query",
                        params: ["SELECT VALUE id FROM kept"],
                    });
                }),
            );
            expect(answer).toMatchObject([{ result: [new RecordId("kept", 1)] }]);
        } finally {
            await Effect.runPromise(Scope.close(scope, Exit.void));
            await Effect.runPromise(owner.awaitReleased("1 second"));
            rmSync(directory, { recursive: true, force: true });
        }
    });

    test("a closing owner refuses acquisition before its own finalizer runs", async () => {
        const outcome = await Effect.runPromise(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const owner = yield* Scope.provide(ownedNodeStorage({ storage: "memory" }), scope);
                let accepted: boolean | undefined;
                yield* Scope.addFinalizer(
                    scope,
                    Effect.gen(function* () {
                        const built = yield* Effect.exit(Effect.scoped(Layer.build(owner.layer)));
                        accepted = Exit.isSuccess(built);
                    }),
                );
                yield* Scope.close(scope, Exit.void);
                return accepted;
            }),
        );
        expect(outcome).toBe(false);
    });

    test("an unused owner refuses acquisition and reports an unconfirmed close after scope exit", async () => {
        const owner = await Effect.runPromise(
            Effect.scoped(ownedNodeStorage({ storage: "memory" })),
        );
        expect(
            await Effect.runPromise(Effect.flip(Effect.scoped(Layer.build(owner.layer)))),
        ).toBeInstanceOf(SurrealConnectError);
        expect(await Effect.runPromise(Effect.flip(owner.awaitReleased("1 second")))).toMatchObject(
            { _tag: "NodeStorageReleaseError", reason: "owner-closed" },
        );
    });

    test("a failed engine acquisition never reports a released directory", async () => {
        const directory = mkdtempSync(join(tmpdir(), "surrealdb-owner-refused-"));
        const scope = await Effect.runPromise(Scope.make());
        try {
            const file = join(directory, "file");
            writeFileSync(file, "not a directory");
            const owner = await Effect.runPromise(
                Scope.provide(
                    ownedNodeStorage({ storage: `surrealkv://${join(file, "db")}` }),
                    scope,
                ),
            );
            const refusal = await Effect.runPromise(
                Effect.flip(Effect.scoped(Layer.build(owner.layer))),
            );
            expect(refusal).toBeInstanceOf(SurrealConnectError);
            for (let read = 0; read < 2; read++) {
                const release = await Effect.runPromise(
                    Effect.flip(owner.awaitReleased("1 second")),
                );
                expect(release).toMatchObject({
                    _tag: "NodeStorageReleaseError",
                    reason: "not-opened",
                });
            }
        } finally {
            await Effect.runPromise(Scope.close(scope, Exit.void));
            rmSync(directory, { recursive: true, force: true });
        }
    });

    test("A-R14: closing the layer ends a call in flight as `closed`, and frees its store", async () => {
        const directory = mkdtempSync(join(tmpdir(), "surrealdb-node-"));
        try {
            const layer = () => NodeEngine.layer({ storage: `surrealkv://${directory}` });
            const { inFlight, closeTook } = await Effect.runPromise(
                Effect.gen(function* () {
                    const scope = yield* Scope.make();
                    const context = yield* Scope.provide(Layer.build(layer()), scope);
                    const transport = Context.get(context, SurrealTransport);
                    yield* transport.request({ method: "use", params: ["main", "main"] });
                    const call = yield* Effect.forkChild(
                        Effect.exit(
                            transport.request({
                                method: "query",
                                params: ["SLEEP 450ms; RETURN 8"],
                            }),
                        ),
                    );
                    yield* Effect.sleep("50 millis");
                    const started = performance.now();
                    yield* Scope.close(scope, Exit.void);
                    const closeTook = performance.now() - started;
                    return { inFlight: yield* Fiber.join(call), closeTook };
                }),
            );
            // The close does not wait for the statement the engine still runs: 400 ms are left.
            expect(closeTook).toBeLessThan(150);
            const found = Exit.findErrorOption(inFlight);
            const error = found._tag === "Some" ? found.value : undefined;
            expect(error).toBeInstanceOf(SurrealCallTerminatedError);
            expect(error instanceof SurrealCallTerminatedError && error.reason).toBe("closed");
            // The engine was released: its store is unlocked once that statement ends.
            await Effect.runPromise(Effect.sleep("1 second"));
            const answer = await against(
                layer(),
                Effect.flatMap(SurrealTransport, (transport) =>
                    transport.request({ method: "query", params: ["RETURN 1"] }),
                ),
            );
            expect(answer).toMatchObject([{ result: 1 }]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });
});

describe("NodeEngine.layer under the Promise client", () => {
    test("a closed client frees its directory, so the next client opens it with its data", async () => {
        const directory = mkdtempSync(join(tmpdir(), "surrealdb-promise-"));
        try {
            const connect = () =>
                SurrealClient.connect({
                    engine: NodeEngine.layer({ storage: `surrealkv://${directory}` }),
                    namespace: "main",
                    database: "main",
                });
            const first = await connect();
            await first.create(new RecordId("kept", 1), { content: { name: "a" } });
            await first.close();
            await using second = await connect();
            const [names] = await second.query("SELECT VALUE name FROM kept");
            expect(names).toEqual(["a"]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    test("a client has the engine's capabilities: a live query, a session and a transaction", async () => {
        await using db = await SurrealClient.connect({
            engine: NodeEngine.layer({ storage: "memory" }),
            namespace: "main",
            database: "main",
        });
        await db.query("DEFINE TABLE seen SCHEMALESS");
        await using live = await db.live(new Table("seen"));
        await db.withTransaction(async (tx) => {
            await tx.create(new RecordId("seen", 1), { content: { by: "tx" } });
        });
        for await (const event of live) {
            expect(event).toMatchObject({ action: "CREATE", value: { by: "tx" } });
            break;
        }
        await using session = await db.newSession();
        await session.use({ namespace: "main", database: "main" });
        const [seen] = await session.query("SELECT VALUE by FROM seen");
        expect(seen).toEqual(["tx"]);
    });
});

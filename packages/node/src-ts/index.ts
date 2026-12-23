/**
 * The 3.0 entry of `@surrealdb/node`: SurrealDB embedded in Node.js, Bun or Deno, as a transport
 * layer (decision 15).
 *
 * ```ts
 * const Live = Surreal.layer().pipe(Layer.provideMerge(NodeEngine.layer({ storage: "memory" })));
 * ```
 *
 * A Promise program gives the same layer to the client of `surrealdb`, and imports nothing from
 * `effect`:
 *
 * ```ts
 * const db = await SurrealClient.connect({ engine: NodeEngine.layer({ storage: "memory" }) });
 * ```
 *
 * The engine opens when the layer is built. Closing the scope requests release, which can
 * finish later if the native engine is still running a call. Use ownedNodeStorage and wait
 * for its release before reusing a directory. The layer provides the transport and the four
 * capabilities an engine has, named one by one, and fails only with `SurrealConnectError`.
 */

import { SurrealConnectError, type Transport } from "@surrealdb/effect";
import {
    type ConnectionOptions,
    type QueryStream,
    SurrealNodeEngine,
} from "@surrealdb/node-native";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import { acquireSupervised } from "./acquire.ts";
import {
    layer as engineLayer,
    type NativeEngine,
    type NativeFrames,
    NativeRejection,
    type Running,
    release,
} from "./embedded/engine.ts";

/**
 * Where the engine keeps its data: in memory, or in a directory with one of the storage engines
 * the addon embeds. A WebSocket or HTTP address is not a storage, and does not compile.
 */
export type NodeStorage =
    | "memory"
    | `rocksdb://${string}`
    | `surrealkv://${string}`
    | `surrealkv+versioned://${string}`;

export interface NodeEngineOptions {
    readonly storage: NodeStorage;
    /** The engine's own options: its capabilities, timeouts and the defaults it creates. */
    readonly engine?: ConnectionOptions;
}

/** The address the addon opens. `memory` is its `mem://`. */
const endpointOf = (storage: NodeStorage): string => (storage === "memory" ? "mem://" : storage);

const rejected = (cause: unknown) => new NativeRejection({ cause });

/** A streamed query of the addon. Each `next` is one frame; the addon holds no more than one. */
const framesOf = (stream: QueryStream): NativeFrames => ({
    next: Effect.tryPromise({ try: () => stream.next(), catch: rejected }),
    close: Effect.ignore(Effect.tryPromise({ try: () => stream.close(), catch: rejected })),
});

/** How long a close waits for the addon to close its storage, when it left no call running. */
const releaseLimit = Duration.seconds(5);

/** The client releases the engine. The outer owner scope observes its one native close. */
const close = (opened: SurrealNodeEngine, left: Running, owner?: ReleaseNotice) =>
    Effect.gen(function* () {
        let started = false;
        const free = Effect.tryPromise({
            try: () => {
                started = true;
                return opened.free();
            },
            catch: rejected,
        });
        if (!owner) return yield* release(left, free, releaseLimit);

        const observed = Effect.matchEffect(free, {
            onSuccess: () => Deferred.succeed(owner.done, undefined),
            onFailure: () =>
                Deferred.fail(owner.done, new NodeStorageReleaseError({ reason: "failed" })),
        });
        const observer = yield* Effect.forkIn(observed, owner.scope, { startImmediately: true });
        // A scope already closed will not start a fiber. Join any unstarted
        // observer before falling back to the client's own release.
        if (!started) {
            yield* Fiber.interrupt(observer);
            if (!started) return yield* release(left, free, releaseLimit);
        }
        yield* release(left, Effect.asVoid(Fiber.await(observer)), releaseLimit);
    });

/** The layer always owns the engine, including when the observer closes first. */
const open = (options: NodeEngineOptions, left: Running, owner?: ReleaseNotice) =>
    Effect.gen(function* () {
        const failed = (cause: unknown) => new SurrealConnectError({ attempts: 1, cause });
        const connect = Effect.tryPromise({
            try: () => SurrealNodeEngine.connect(endpointOf(options.storage), options.engine),
            catch: (cause) => {
                if (owner)
                    Deferred.doneUnsafe(
                        owner.done,
                        Exit.fail(new NodeStorageReleaseError({ reason: "not-opened" })),
                    );
                return failed(cause);
            },
        });
        const client = yield* Effect.scope;
        if (owner?.startup && (client === owner.startup || client.state._tag === "Closed")) {
            yield* Deferred.fail(owner.done, new NodeStorageReleaseError({ reason: "not-opened" }));
            return yield* Effect.fail(
                new SurrealConnectError({
                    attempts: 0,
                    cause: "Use an open client scope separate from application startup",
                }),
            );
        }
        const engine = yield* owner?.startup
            ? acquireSupervised(connect, owner.startup, (opened) => close(opened, left, owner))
            : Effect.acquireRelease(connect, (opened) => close(opened, left, owner));
        const receiver = yield* Effect.tryPromise({
            try: () => engine.notifications(),
            catch: failed,
        });
        if (owner?.startup && client.state._tag === "Closed") return yield* Effect.interrupt;
        const native: NativeEngine = {
            version: SurrealNodeEngine.version(),
            execute: (payload) =>
                Effect.tryPromise({ try: () => engine.execute(payload), catch: rejected }),
            queryStream: (payload) =>
                Effect.map(
                    Effect.tryPromise({ try: () => engine.queryStream(payload), catch: rejected }),
                    framesOf,
                ),
            notification: Effect.tryPromise({ try: () => receiver.recv(), catch: rejected }),
            import: (text) =>
                Effect.tryPromise({ try: () => engine.import(text), catch: rejected }),
            export: (options) =>
                Effect.tryPromise({ try: () => engine.export(options), catch: rejected }),
        };
        return native;
    });

/** What `NodeEngine` offers. */
export interface NodeEngineShape {
    /** The engine as a transport. Its channels are `Transport.EngineTransportLayer`'s exactly. */
    readonly layer: (options: NodeEngineOptions) => Transport.EngineTransportLayer;
    /** The version of SurrealDB the addon embeds, independent of this package's version. */
    readonly version: Effect.Effect<string>;
}

/**
 * The version of SurrealDB the addon embeds, independent of this package's version. It is
 * `NodeEngine.version` as a plain function, for a program that imports nothing from `effect`.
 */
export const engineVersion = (): string => SurrealNodeEngine.version();

export const NodeEngine: NodeEngineShape = Object.freeze({
    layer: (options: NodeEngineOptions) => engineLayer((left) => open(options, left)),
    version: Effect.sync(engineVersion),
});

/** A pending close may be observed again. A failed close does not prove the path is free. */
export class NodeStorageReleaseError extends Data.TaggedError("NodeStorageReleaseError")<{
    readonly reason: "pending" | "failed" | "not-opened" | "invalid-timeout" | "owner-closed";
}> {}

interface ReleaseNotice {
    readonly done: Deferred.Deferred<void, NodeStorageReleaseError>;
    readonly scope: Scope.Scope;
    readonly startup: Scope.Scope | undefined;
}

/** A single layer acquisition and the storage release it owns. The client's close ends
 * dispatch. Await this receipt separately before reopening or removing a directory. */
export interface OwnedNodeStorage {
    readonly layer: Transport.EngineTransportLayer;
    /** Each wait lasts at most five seconds. A pending result leaves the same release available. */
    readonly awaitReleased: (
        timeout: Duration.Input,
    ) => Effect.Effect<void, NodeStorageReleaseError>;
}

/** Acquire outside the client scope, so that release can still be observed after client close.
 * Supply a separate application startup scope to interrupt the client wait for a slow
 * acquisition. This scope must outlive the client and the release observer. Closing it
 * joins the pending native operation, which the addon cannot cancel. */
export const ownedNodeStorage = (
    options: NodeEngineOptions,
    startup?: Scope.Scope,
): Effect.Effect<OwnedNodeStorage, never, Scope.Scope> =>
    Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const done = yield* Deferred.make<void, NodeStorageReleaseError>();
        let used = false;
        yield* Effect.addFinalizer(() =>
            Deferred.fail(done, new NodeStorageReleaseError({ reason: "owner-closed" })),
        );
        const layer = engineLayer((left) =>
            Effect.suspend(() => {
                if (used || scope.state._tag === "Closed")
                    return Effect.fail(
                        new SurrealConnectError({
                            attempts: 0,
                            cause: "The storage owner was already used or closed",
                        }),
                    );
                used = true;
                if (startup && (startup === scope || startup.state._tag === "Closed")) {
                    Deferred.doneUnsafe(
                        done,
                        Exit.fail(new NodeStorageReleaseError({ reason: "not-opened" })),
                    );
                    return Effect.fail(
                        new SurrealConnectError({
                            attempts: 0,
                            cause: "Use an open application startup scope separate from the storage owner",
                        }),
                    );
                }
                return open(options, left, { scope, done, startup });
            }),
        );
        const awaitReleased: OwnedNodeStorage["awaitReleased"] = (timeout) =>
            Effect.suspend(() => {
                const limit = Duration.fromInput(timeout);
                if (Option.isNone(limit) || Duration.isNegative(limit.value))
                    return Effect.fail(new NodeStorageReleaseError({ reason: "invalid-timeout" }));
                return Effect.timeoutOrElse(Deferred.await(done), {
                    duration: Duration.min(limit.value, releaseLimit),
                    orElse: () => Effect.fail(new NodeStorageReleaseError({ reason: "pending" })),
                });
            });
        return Object.freeze({ layer, awaitReleased });
    });

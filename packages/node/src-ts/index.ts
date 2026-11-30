/**
 * The 3.0 entry of `@surrealdb/node`: SurrealDB embedded in Node.js, Bun or Deno, as a transport
 * layer (decision 15).
 *
 * ```ts
 * const Live = Surreal.layer().pipe(Layer.provideMerge(NodeEngine.layer({ storage: "memory" })));
 * ```
 *
 * The engine opens when the layer is built and is freed when its scope closes; a file-backed
 * store is unlocked once the layer is gone, or, when the close ended a call the engine still
 * ran, once that call's statement ends. The layer provides the transport and the four
 * capabilities an engine has, named one by one, and fails only with `SurrealConnectError`.
 */
import {
    type ConnectionOptions,
    type QueryStream,
    SurrealNodeEngine,
} from "@surrealdb/node-native";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { SurrealConnectError, type Transport } from "surrealdb";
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

/**
 * Opens the addon in the current scope, and frees it when the scope closes. A call the close
 * ended still runs in the addon, which closes the storage only once it ends: the close does not
 * wait for that (`release`).
 */
const open = (options: NodeEngineOptions, left: Running) =>
    Effect.gen(function* () {
        const failed = (cause: unknown) => new SurrealConnectError({ attempts: 1, cause });
        const engine = yield* Effect.acquireRelease(
            Effect.tryPromise({
                try: () => SurrealNodeEngine.connect(endpointOf(options.storage), options.engine),
                catch: failed,
            }),
            // Resolves once the storage is closed, so a file-backed path is free again.
            (opened) =>
                release(
                    left,
                    Effect.tryPromise({ try: () => opened.free(), catch: rejected }),
                    releaseLimit,
                ),
        );
        const receiver = yield* Effect.tryPromise({
            try: () => engine.notifications(),
            catch: failed,
        });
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

export const NodeEngine: NodeEngineShape = Object.freeze({
    layer: (options: NodeEngineOptions) => engineLayer((left) => open(options, left)),
    version: Effect.sync(() => SurrealNodeEngine.version()),
});

/**
 * The 3.0 entry of `@surrealdb/wasm`: SurrealDB compiled to WebAssembly, as a transport layer
 * (decision 15), in this thread or in a Web Worker.
 *
 * ```ts
 * const Live = Surreal.layer().pipe(Layer.provideMerge(WasmEngine.layerLocal({ storage: "memory" })));
 * ```
 *
 * The engine opens when the layer is built and closes when its scope closes. Each layer provides
 * the transport and the four capabilities an engine has, named one by one, and fails only with
 * `SurrealConnectError`. Both have the type `Transport.EngineShape` declares.
 */

import type { Transport } from "@surrealdb/effect";
import type { ConnectionOptions } from "@surrealdb/wasm-native";
import { layer as engineLayer } from "../../node/src-ts/embedded/engine.ts";
import { openLocal } from "./local.ts";
import { openWorker } from "./remote.ts";

/**
 * The 4.x engine stores a named SurrealKV database in the browser's origin private
 * file system (OPFS). It requires a dedicated worker, including for the legacy spelling
 * `indxdb://name`. Use layerWorker from a page, or layerLocal inside a dedicated worker.
 * Memory works in both contexts.
 */
export type WasmStorage = Transport.EngineStorage | `surrealkv://${string}`;

export interface WasmEngineOptions {
    /** In memory, or under an origin-scoped name. See `WasmStorage`. */
    readonly storage: WasmStorage;
    /** The engine's own options: its capabilities, timeouts and the defaults it creates. */
    readonly engine?: ConnectionOptions;
}

export interface WasmWorkerOptions extends WasmEngineOptions {
    /**
     * Makes the worker. By default, a module worker of the script this package builds beside
     * its entry, `worker-agent.mjs`. A bundler that moves the script needs this.
     */
    readonly createWorker?: () => Worker;
}

/** The address the engine opens. `memory` is its `mem://`. */
const endpointOf = (storage: WasmStorage): string => (storage === "memory" ? "mem://" : storage);

const defaultWorker = (): Worker =>
    new Worker(new URL(/* @vite-ignore */ "./worker-agent.mjs", import.meta.url), {
        type: "module",
    });

/** What `WasmEngine` offers: `Transport.EngineShape`, with the engine's own options. */
export interface WasmEngineShape extends Transport.EngineShape {
    readonly layerLocal: (options: WasmEngineOptions) => Transport.EngineTransportLayer;
    readonly layerWorker: (options: WasmWorkerOptions) => Transport.EngineTransportLayer;
}

export const WasmEngine: WasmEngineShape = Object.freeze({
    layerLocal: (options: WasmEngineOptions) =>
        engineLayer((left) => openLocal(endpointOf(options.storage), options.engine, left)),
    layerWorker: (options: WasmWorkerOptions) =>
        engineLayer((left) =>
            openWorker(
                options.createWorker ?? defaultWorker,
                endpointOf(options.storage),
                options.engine,
                left,
            ),
        ),
});

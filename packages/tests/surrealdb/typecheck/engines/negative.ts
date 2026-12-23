/**
 * Mistakes with the embedded engines that do not compile. Each marked line must fail for the
 * reason it names; `bun run v3:types` fails if one compiles.
 */

import type { SessionId, TransactionId, Transport } from "@surrealdb/effect";
import type { Effect } from "effect";
import type {
    EngineCallFailure,
    EngineShapes,
    NativeEngine,
} from "../../../../node/src-ts/embedded/engine.ts";
import { NodeEngine, ownedNodeStorage } from "../../../../node/src-ts/index.ts";
import { WasmEngine } from "../../../../wasm/src-ts/index.ts";
import type {
    Answers,
    FrameReply,
    WorkerRequest,
} from "../../../../wasm/src-ts/worker/protocol.ts";

type Layer = Transport.EngineTransportLayer;
type Call = Effect.Effect<void, EngineCallFailure>;

// ---- Each engine takes its own kind of storage, not an address (decision 34).

// @ts-expect-error The startup supervisor must be an application scope.
ownedNodeStorage({ storage: "memory" }, { timeout: 1 });
declare const owned: Effect.Success<ReturnType<typeof ownedNodeStorage>>;
// @ts-expect-error observing native release requires a scope that outlives the client
export const unscopedOwner: Effect.Effect<typeof owned> = ownedNodeStorage({ storage: "memory" });
// @ts-expect-error an incomplete release must be handled before treating a directory as free
export const infallibleRelease: Effect.Effect<void> = owned.awaitReleased("1 second");
// @ts-expect-error a Node storage owner cannot open a browser database
ownedNodeStorage({ storage: "indxdb://web" });

export const nodeInMemory: Layer = NodeEngine.layer({ storage: "memory" });
export const nodeOnDisk: Layer = NodeEngine.layer({ storage: "surrealkv:///var/lib/app" });
export const wasmInIndexedDb: Layer = WasmEngine.layerLocal({ storage: "indxdb://app" });
// SurrealDB 4.0's name for the browser's store, beside the 3.x form above.
export const wasmInSurrealKv: Layer = WasmEngine.layerLocal({ storage: "surrealkv://app" });
export const workerInSurrealKv: Layer = WasmEngine.layerWorker({ storage: "surrealkv://app" });

// @ts-expect-error a browser store is named with its scheme: `surrealkv://app`, not `surrealkv:app`
export const wasmInSurrealKvNoSlashes: Layer = WasmEngine.layerLocal({ storage: "surrealkv:app" });

// @ts-expect-error a WebSocket address is not a storage of the Node engine
export const nodeOverWebSocket: Layer = NodeEngine.layer({ storage: "ws://localhost:8000/rpc" });

// @ts-expect-error the Node engine has no IndexedDB, which only a browser has
export const nodeInIndexedDb: Layer = NodeEngine.layer({ storage: "indxdb://app" });

// @ts-expect-error the WebAssembly engine has no RocksDB, which only the addon embeds
export const wasmOnRocksDb: Layer = WasmEngine.layerLocal({ storage: "rocksdb:///var/lib/app" });

// @ts-expect-error an HTTP address is not a storage of the worker's engine
export const workerOverHttp: Layer = WasmEngine.layerWorker({ storage: "http://localhost:8000" });

declare const somewhere: string;
// @ts-expect-error a plain string is not a storage: it could be any address
export const anyStorage: Layer = NodeEngine.layer({ storage: somewhere });

export const unknownOption: Layer = NodeEngine.layer({
    storage: "memory",
    // @ts-expect-error the engine's options are the addon's: an unknown option is refused
    engine: { strict: true },
});

// ---- Ids are sealed and kept apart (decision 29).

declare const shapes: EngineShapes;
declare const session: SessionId;
declare const transaction: TransactionId;

// @ts-expect-error a session id is made by `attach`, never from a plain string
export const madeUpSession: Call = shapes.sessions.detach("6b1f3c1e-0000-4000-8000-000000000000");

// @ts-expect-error a session id is not a transaction id: the arguments are swapped
export const swapped: Call = shapes.transactions.commit(session, transaction);

// @ts-expect-error a transaction id is never made from a plain string
export const madeUpTransaction: Call = shapes.transactions.cancel("t", session);

// ---- The engine's rejection never reaches a caller (decision 32).

declare const native: NativeEngine;

// @ts-expect-error a rejection of the engine is not a failure a caller can be given
export const rejectionLeaks: Effect.Effect<Uint8Array, EngineCallFailure> = native.execute(
    new Uint8Array(),
);

// ---- The worker's messages carry what their kind needs, and are answered in kind.

// @ts-expect-error a call to the worker carries its payload
export const noPayload: WorkerRequest = { id: 1, kind: "execute" };

// @ts-expect-error a streamed query is pulled over its own port, which it must carry
export const noPort: WorkerRequest = { id: 1, kind: "query-stream", payload: new Uint8Array() };

// @ts-expect-error the worker answers a call with bytes, not text
export const answeredInText: Answers["execute"] = "result";

// @ts-expect-error a frame is bytes: the layer decodes it
export const decodedFrame: FrameReply = { kind: "frame", value: { rows: [] } };

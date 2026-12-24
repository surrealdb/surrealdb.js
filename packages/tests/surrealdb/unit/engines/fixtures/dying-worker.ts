/**
 * A worker script that opens, and dies at the first call: it answers `connect` and opens a
 * streamed query whose frames it never sends, then throws on `execute`, which the host sees as
 * the worker's `error` event. It stands for a worker whose engine crashed after it was ready.
 */
import type { WorkerReply, WorkerRequest } from "../../../../../wasm/src-ts/worker/protocol.ts";

self.addEventListener("message", (event: MessageEvent) => {
    // type assertion: the layer posts only the requests of `protocol.ts` to this worker.
    const request = event.data as WorkerRequest;
    switch (request.kind) {
        case "connect": {
            const reply: WorkerReply = { id: request.id, ok: true, value: "surrealdb-3.0.0" };
            self.postMessage(reply);
            return;
        }
        case "query-stream": {
            // Pulls are taken and never answered.
            request.port.onmessage = () => {};
            const reply: WorkerReply = { id: request.id, ok: true, value: null };
            self.postMessage(reply);
            return;
        }
        case "execute":
            throw new Error("the engine crashed");
    }
});

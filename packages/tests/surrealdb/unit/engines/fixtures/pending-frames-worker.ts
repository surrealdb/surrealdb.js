/**
 * A worker script whose streamed queries never send a frame: it answers `connect`, opens every
 * streamed query and takes its pulls without answering them, and answers `close`. It stands for
 * an engine whose statement is still running when the layer closes.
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
        case "close": {
            const reply: WorkerReply = { id: request.id, ok: true, value: null };
            self.postMessage(reply);
            return;
        }
    }
});

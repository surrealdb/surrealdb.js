/**
 * A worker script that opens and then never answers again: not a call, not a notification, not
 * the request to close. It stands for a worker whose engine hangs, so the layer's limit on
 * closing is what ends it.
 */
import type { WorkerReply, WorkerRequest } from "../../../../../wasm/src-ts/worker/protocol.ts";

self.addEventListener("message", (event: MessageEvent) => {
    // type assertion: the layer posts only the requests of `protocol.ts` to this worker.
    const request = event.data as WorkerRequest;
    if (request.kind !== "connect") return;
    const reply: WorkerReply = { id: request.id, ok: true, value: "4.0.0" };
    self.postMessage(reply);
});

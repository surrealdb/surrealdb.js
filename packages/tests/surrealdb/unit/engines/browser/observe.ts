/** Loaded beside the real worker agent. Count the requests on its own frame port without
 * changing the requests, replacing the transport or introducing another queue. */
import type { FrameRequest, WorkerRequest } from "../../../../../wasm/src-ts/worker/protocol.ts";

self.addEventListener("message", (event: MessageEvent<WorkerRequest>) => {
    const request = event.data;
    if (request.kind !== "query-stream") return;
    request.port.addEventListener("message", ({ data }: MessageEvent<FrameRequest>) => {
        self.postMessage({ observed: data.kind });
        if (data.kind === "pull" && self.location.hash === "#stop") {
            self.close();
            throw new Error("intentional worker exit during a pull");
        }
    });
});

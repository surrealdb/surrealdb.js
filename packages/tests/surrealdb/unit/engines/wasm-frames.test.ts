/**
 * The frame reader of a streamed query of the WebAssembly worker is made only once the worker
 * opened the query (review finding B-R12.2). A reader made before would stay among the readers
 * that a death of the worker ends, though the query never opened: each refused open would leave
 * one behind, and the death would close its port a second time. Driven by a scripted worker in
 * this thread, which refuses to open the query and then dies.
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { running } from "../../../../node/src-ts/embedded/engine.ts";
import { openWorker } from "../../../../wasm/src-ts/remote.ts";
import type { WorkerReply, WorkerRequest } from "../../../../wasm/src-ts/worker/protocol.ts";

/** A worker in this thread: it opens the engine, refuses every streamed query, and can die. */
class ScriptedWorker extends EventTarget {
    postMessage(request: WorkerRequest): void {
        const reply: WorkerReply =
            request.kind === "connect"
                ? { id: request.id, ok: true, value: "surrealdb-3.0.0" }
                : request.kind === "query-stream"
                  ? { id: request.id, ok: false, error: "refused" }
                  : { id: request.id, ok: true, value: null };
        queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: reply })));
    }
    terminate(): void {}
    die(): void {
        this.dispatchEvent(new Event("error"));
    }
}

const close = MessagePort.prototype.close;
let closes = 0;
afterEach(() => {
    MessagePort.prototype.close = close;
});

describe("the frame reader of a WebAssembly worker's streamed query (B-R12.2)", () => {
    test("a query the worker refused to open leaves no reader for the worker's death to end", async () => {
        MessagePort.prototype.close = function (this: MessagePort) {
            closes += 1;
            close.call(this);
        };
        const worker = new ScriptedWorker();
        // type assertion: the layer uses only the members of `Worker` that the scripted worker has
        const asWorker = worker as unknown as Worker;
        const result = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const engine = yield* openWorker(
                        () => asWorker,
                        "mem://",
                        undefined,
                        running(),
                    );
                    const opened = yield* Effect.exit(engine.queryStream(new Uint8Array([0])));
                    const before = closes;
                    worker.die();
                    return { opened, closedAtDeath: closes - before, before };
                }),
            ),
        );
        expect(Exit.isFailure(result.opened)).toBe(true);
        // The refused open closed its own port once.
        expect(result.before).toBe(1);
        expect(result.closedAtDeath).toBe(0);
    });
});

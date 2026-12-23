/**
 * The worker script of `WasmEngine.layerWorker`: the WebAssembly engine, run in a Web Worker.
 *
 * It imports nothing from Effect, directly or through what it imports (decision 4), which
 * `bun run v3:imports` checks by following every import from this file. It answers the requests
 * of `protocol.ts`, one engine per worker, and is pulled, never pushed: the next notification and
 * the next frame of a query are read from the engine only when the layer asks for them.
 *
 * It throws nothing to its host: a failure of the engine is answered as the failure of the
 * request that met it, in text, since an error object does not survive every structured clone.
 */
import init, { type ConnectionOptions, SurrealWasmEngine } from "@surrealdb/wasm-native";
import type {
    Answers,
    FrameReply,
    FrameRequest,
    RequestKind,
    WorkerReply,
    WorkerRequest,
} from "./protocol.ts";

let engine: SurrealWasmEngine | undefined;
let notifications: ReadableStreamDefaultReader<unknown> | undefined;

const textOf = (error: unknown): string =>
    error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const reply = (message: WorkerReply, transfer: Array<Transferable> = []): void => {
    self.postMessage(message, { transfer });
};

const closed = "the engine is not open";

/** A chunk of one of the engine's streams, which are typed as any value. */
const bytesOf = (value: unknown): Uint8Array | undefined =>
    value instanceof Uint8Array ? value : undefined;

const connect = async (endpoint: string, options: ConnectionOptions | undefined) => {
    await close();
    await init();
    engine = await SurrealWasmEngine.connect(endpoint, options);
    notifications = engine.notifications().getReader();
    return SurrealWasmEngine.version();
};

const close = async () => {
    const reader = notifications;
    const opened = engine;
    notifications = undefined;
    engine = undefined;
    await reader?.cancel().catch(() => undefined);
    await opened?.close().catch(() => undefined);
    opened?.free();
};

const nextNotification = async (): Promise<Uint8Array | null> => {
    if (notifications === undefined) return null;
    const { done, value } = await notifications.read();
    if (done) return null;
    return bytesOf(value) ?? null;
};

/**
 * Serves the frames of one query on its port, one for each pull. A cancel can come while a read
 * is in flight, so `ended` keeps the port quiet after it.
 */
const serve = (reader: ReadableStreamDefaultReader<unknown>, port: MessagePort): void => {
    let ended = false;
    const end = (last: FrameReply | undefined) => {
        if (ended) return;
        ended = true;
        if (last !== undefined) port.postMessage(last);
        port.close();
    };
    port.onmessage = async (event: MessageEvent) => {
        // type assertion: the layer posts only frame requests on this port.
        const request = event.data as FrameRequest;
        if (request.kind === "cancel") {
            end(undefined);
            await reader.cancel().catch(() => undefined);
            return;
        }
        try {
            const { done, value } = await reader.read();
            if (ended) return;
            const bytes = bytesOf(value);
            if (done) return end({ kind: "done" });
            if (bytes === undefined) return end({ kind: "error", error: "a frame is not bytes" });
            port.postMessage({ kind: "frame", value: bytes } satisfies FrameReply, [bytes.buffer]);
        } catch (error) {
            end({ kind: "error", error: textOf(error) });
        }
    };
};

const answer = async (request: WorkerRequest): Promise<Answers[RequestKind]> => {
    switch (request.kind) {
        case "connect":
            return connect(request.endpoint, request.options);
        case "close":
            await close();
            return null;
        case "notification":
            return nextNotification();
        case "execute": {
            if (engine === undefined) return Promise.reject(closed);
            return engine.execute(request.payload);
        }
        case "import": {
            if (engine === undefined) return Promise.reject(closed);
            await engine.import(request.input);
            return null;
        }
        case "export": {
            if (engine === undefined) return Promise.reject(closed);
            return engine.export(request.config);
        }
        case "query-stream": {
            if (engine === undefined) return Promise.reject(closed);
            const stream: ReadableStream<unknown> = await engine.query_stream(request.payload);
            serve(stream.getReader(), request.port);
            return null;
        }
    }
};

self.addEventListener("message", async (event: MessageEvent) => {
    // type assertion: the layer posts only the requests of `protocol.ts` to this worker.
    const request = event.data as WorkerRequest;
    try {
        const value = await answer(request);
        reply(
            { id: request.id, ok: true, value },
            value instanceof Uint8Array ? [value.buffer] : [],
        );
    } catch (error) {
        reply({ id: request.id, ok: false, error: textOf(error) });
    }
});

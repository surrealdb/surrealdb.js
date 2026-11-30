/**
 * The messages between the WebAssembly engine's layer and its worker. Types only: the worker
 * script imports nothing from Effect, and neither does this file.
 *
 * Every request names what it asks for, and `Answers` gives the answer of each, so the layer
 * reads an answer as the type its request asked for. A request's `id` is the layer's own count;
 * it never leaves the pair.
 *
 * The worker is pulled, never pushed: it answers a `notification` request with the engine's next
 * notification, and a frame request on a query's port with that query's next frame. So the
 * engine's own buffers are the only ones, and a reader that stops pulling stops the engine.
 */
import type { ConnectionOptions } from "@surrealdb/wasm-native";

/** What the layer asks of the worker, by kind. */
export interface Requests {
    /** Opens the engine. Answered with the version of SurrealDB it embeds. */
    readonly connect: {
        readonly endpoint: string;
        readonly options: ConnectionOptions | undefined;
    };
    /** One call. Answered with the engine's answer. */
    readonly execute: { readonly payload: Uint8Array };
    /** Opens a streamed query whose frames are pulled over `port`. Answered once it is open. */
    readonly "query-stream": { readonly payload: Uint8Array; readonly port: MessagePort };
    /** Answered with the engine's next notification, or `null` once it sends no more. */
    readonly notification: Readonly<Record<never, never>>;
    /** Runs SurrealQL text as an import. */
    readonly import: { readonly input: string };
    /** Answered with the database as SurrealQL text; `config` is the CBOR of its options. */
    readonly export: { readonly config: Uint8Array };
    /** Closes the engine. */
    readonly close: Readonly<Record<never, never>>;
}

/** The answer of each kind of request. */
export interface Answers {
    readonly connect: string;
    readonly execute: Uint8Array;
    readonly "query-stream": null;
    readonly notification: Uint8Array | null;
    readonly import: null;
    readonly export: string;
    readonly close: null;
}

export type RequestKind = keyof Requests & keyof Answers;

/** One request, as it is posted. */
export type WorkerRequest = {
    readonly [Kind in RequestKind]: { readonly id: number; readonly kind: Kind } & Requests[Kind];
}[RequestKind];

/** The answer to the request of the same `id`: its value, or the engine's failure as text. */
export type WorkerReply =
    | { readonly id: number; readonly ok: true; readonly value: Answers[RequestKind] }
    | { readonly id: number; readonly ok: false; readonly error: string };

/** What the layer asks on a query's port: its next frame, or to abandon it. */
export type FrameRequest = { readonly kind: "pull" } | { readonly kind: "cancel" };

/** What the worker answers on a query's port. After `done` or `error` it sends nothing more. */
export type FrameReply =
    | { readonly kind: "frame"; readonly value: Uint8Array }
    | { readonly kind: "done" }
    | { readonly kind: "error"; readonly error: string };

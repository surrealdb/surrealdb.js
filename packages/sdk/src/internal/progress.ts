/**
 * How far an upload or a download has got, as 2.2.2 counts it (`internal/progress.ts`): each
 * chunk adds its bytes to `loaded`, against a `total` when one is known, and the caller's callback
 * is told after each. A callback that throws does not fail the transfer; it is not called again,
 * and what it threw is kept, for the operation to report.
 */
import * as Effect from "effect/Effect";
import type { EndpointBody, ProgressCallback } from "../transport/Transport.ts";

/** A callback, guarded: what it threw first, if it did. */
export interface Reporter {
    readonly report: ProgressCallback;
    /** What the callback threw, wrapped, or `undefined` while it has thrown nothing. */
    readonly thrown: () => { readonly error: unknown } | undefined;
}

export const reporterOf = (callback: ProgressCallback): Reporter => {
    let thrown: { readonly error: unknown } | undefined;
    return {
        report: (progress) => {
            if (thrown !== undefined) return;
            try {
                callback(progress);
            } catch (error) {
                thrown = { error };
            }
        },
        thrown: () => thrown,
    };
};

const utf8 = new TextEncoder();

/** A stream of bytes that reports each chunk as it is read. */
const counted = (
    source: ReadableStream<Uint8Array>,
    report: ProgressCallback,
    total: number | undefined,
): ReadableStream<Uint8Array> => {
    let loaded = 0;
    return source.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
                loaded += chunk.byteLength;
                controller.enqueue(chunk);
                report(total === undefined ? { loaded } : { loaded, total });
            },
        }),
    );
};

/** One chunk of bytes, as a stream. */
const once = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(bytes);
            controller.close();
        },
    });

/**
 * The body as a stream that reports how much of it was read by `fetch`: against its size for
 * text, bytes and a `Blob`, and with no total for a stream, whose size is not known.
 */
export const countedBody = (
    body: EndpointBody,
    report: ProgressCallback,
): ReadableStream<Uint8Array> => {
    if (typeof body === "string") {
        const bytes = utf8.encode(body);
        return counted(once(bytes), report, bytes.byteLength);
    }
    if (body instanceof Uint8Array) return counted(once(body), report, body.byteLength);
    if (body instanceof Blob) return counted(body.stream(), report, body.size);
    return counted(body, report, undefined);
};

/**
 * Reads a response's body in full, chunk by chunk, reporting each against its `Content-Length`
 * when the server sent one and a callback was given. Interrupting it leaves the stream to the
 * request's abort, which errors it.
 */
export const readAll = <E>(
    response: Response,
    report: ProgressCallback | undefined,
    lost: () => E,
): Effect.Effect<Uint8Array, E> =>
    Effect.gen(function* () {
        const source = response.body;
        if (source === null) return new Uint8Array();
        const length = response.headers.get("Content-Length");
        const declared = length === null ? Number.NaN : Number(length);
        const total = Number.isFinite(declared) ? declared : undefined;
        const reader = (report === undefined ? source : counted(source, report, total)).getReader();
        const parts: Array<Uint8Array> = [];
        let size = 0;
        for (;;) {
            const read = yield* Effect.tryPromise({ try: () => reader.read(), catch: lost });
            if (read.done) break;
            parts.push(read.value);
            size += read.value.byteLength;
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) {
            bytes.set(part, offset);
            offset += part.byteLength;
        }
        return bytes;
    });

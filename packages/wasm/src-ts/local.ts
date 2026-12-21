/**
 * The WebAssembly engine in this thread, as the byte interface of the embedded transport.
 */

import { SurrealConnectError } from "@surrealdb/effect";
import init, { type ConnectionOptions, SurrealWasmEngine } from "@surrealdb/wasm-native";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import {
    type NativeEngine,
    type NativeFrames,
    NativeRejection,
    type Running,
    release,
} from "../../node/src-ts/embedded/engine.ts";

const rejected = (cause: unknown) => new NativeRejection({ cause });

/**
 * The module is instantiated once per thread, however many engines open: a second
 * instantiation running beside the first would replace the memory the first engine uses.
 */
let instantiating: ReturnType<typeof init> | undefined;
const instantiate = Effect.tryPromise({
    try: () => {
        instantiating ??= init();
        return instantiating;
    },
    catch: (cause) => new SurrealConnectError({ attempts: 1, cause }),
});

/** One chunk of one of the engine's streams, which are typed as any value. */
const chunkOf = (
    result: Awaited<ReturnType<ReadableStreamDefaultReader<unknown>["read"]>>,
): Effect.Effect<Uint8Array | null, NativeRejection> =>
    result.done
        ? Effect.succeed(null)
        : result.value instanceof Uint8Array
          ? Effect.succeed(result.value)
          : Effect.fail(rejected(result.value));

/** Reads a stream of the engine one chunk at a time: each read is one pull of the engine. */
const readerOf = (reader: ReadableStreamDefaultReader<unknown>) => ({
    next: Effect.flatMap(Effect.tryPromise({ try: () => reader.read(), catch: rejected }), chunkOf),
    close: Effect.ignore(Effect.tryPromise({ try: () => reader.cancel(), catch: rejected })),
});

const framesOf = (stream: ReadableStream<unknown>): NativeFrames => readerOf(stream.getReader());

/** How long a close waits for the engine to close its storage, when it left no call running. */
const releaseLimit = Duration.seconds(5);

/**
 * Opens the engine in the current scope, and closes and frees it when the scope closes. The
 * engine's close waits for a call it still runs, so a close that ended one does not wait for it
 * (`release`).
 */
export const openLocal = (
    endpoint: string,
    options: ConnectionOptions | undefined,
    left: Running,
): Effect.Effect<NativeEngine, SurrealConnectError, Scope.Scope> =>
    Effect.gen(function* () {
        yield* instantiate;
        const engine = yield* Effect.acquireRelease(
            Effect.tryPromise({
                try: () => SurrealWasmEngine.connect(endpoint, options),
                catch: (cause) => new SurrealConnectError({ attempts: 1, cause }),
            }),
            (opened) =>
                Effect.andThen(
                    release(
                        left,
                        Effect.tryPromise({ try: () => opened.close(), catch: rejected }),
                        releaseLimit,
                    ),
                    // While a close that was not waited for still holds the engine, its handle
                    // cannot be taken, and `free` throws: the engine is released by that close,
                    // and the handle by the module's finalizer once the close is done.
                    Effect.ignore(Effect.try({ try: () => opened.free(), catch: rejected })),
                ),
        );
        const notifications = yield* Effect.acquireRelease(
            Effect.sync(() => readerOf(engine.notifications().getReader())),
            (reader) => reader.close,
        );
        const native: NativeEngine = {
            version: SurrealWasmEngine.version(),
            execute: (payload) =>
                Effect.tryPromise({ try: () => engine.execute(payload), catch: rejected }),
            queryStream: (payload) =>
                Effect.map(
                    Effect.tryPromise({ try: () => engine.query_stream(payload), catch: rejected }),
                    framesOf,
                ),
            notification: notifications.next,
            import: (text) =>
                Effect.tryPromise({ try: () => engine.import(text), catch: rejected }),
            export: (options) =>
                Effect.tryPromise({ try: () => engine.export(options), catch: rejected }),
        };
        return native;
    });

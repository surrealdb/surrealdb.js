/**
 * The WebAssembly engine in a Web Worker, as the byte interface of the embedded transport.
 *
 * The worker, its listeners and the engine inside it live in the scope that opened them. Closing
 * the scope asks the worker to close its engine, once and for a limited time (decision 21), then
 * fails every request and every frame pull still waiting with a rejection, removes the listeners
 * and terminates the worker. A request is registered for its answer with `acquireUseRelease`, so a caller that stops
 * waiting withdraws it (decision 19).
 *
 * A worker that raises its `error` event is taken for dead, with that event as the cause, and the
 * death is latched: what waits then fails, a request or a frame pull, and so does everything asked
 * after it, at once. A worker that dies answers nothing, so nothing is left waiting on it.
 */

import { SurrealConnectError } from "@surrealdb/effect";
import type { ConnectionOptions } from "@surrealdb/wasm-native";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Scope from "effect/Scope";
import {
    type NativeEngine,
    type NativeFrames,
    NativeRejection,
    type Running,
    release,
} from "../../node/src-ts/embedded/engine.ts";
import type {
    Answers,
    FrameReply,
    FrameRequest,
    RequestKind,
    Requests,
    WorkerReply,
} from "./worker/protocol.ts";

/** How long closing waits for the worker to close its engine before it terminates the worker. */
const closeLimit = Duration.seconds(5);

const rejected = (cause: unknown) => new NativeRejection({ cause });

/**
 * The death of a worker, latched: its cause once the worker raised `error`, and what to tell of it
 * to the frame pulls waiting then. Plain state of one `openWorker`, never handed to a caller.
 */
interface Death {
    cause: NativeRejection | undefined;
    readonly waiting: Set<(rejection: NativeRejection) => void>;
}

/** The frames of one query, pulled over its own port: one request, one frame. */
const framesOf = (port: MessagePort, death: Death): NativeFrames => {
    let waiting: Deferred.Deferred<Uint8Array | null, NativeRejection> | undefined;
    let ended = false;
    const finish = (exit: Exit.Exit<Uint8Array | null, NativeRejection>) => {
        const settle = waiting;
        waiting = undefined;
        if (settle !== undefined) Deferred.doneUnsafe(settle, exit);
    };
    const end = () => {
        ended = true;
        death.waiting.delete(died);
        port.close();
    };
    /** The worker died: the pull waiting fails, and so does every later one. */
    const died = (rejection: NativeRejection) => {
        end();
        finish(Exit.fail(rejection));
    };
    death.waiting.add(died);
    port.onmessage = (event: MessageEvent) => {
        // type assertion: the worker posts only frame replies on a query's port.
        const reply = event.data as FrameReply;
        if (reply.kind === "frame") return finish(Exit.succeed(reply.value));
        end();
        finish(reply.kind === "done" ? Exit.succeed(null) : Exit.fail(rejected(reply.error)));
    };
    const post = (request: FrameRequest) => port.postMessage(request);
    return {
        next: Effect.suspend(() => {
            if (death.cause !== undefined) return Effect.fail(death.cause);
            if (ended) return Effect.succeed(null);
            const settle = Deferred.makeUnsafe<Uint8Array | null, NativeRejection>();
            waiting = settle;
            post({ kind: "pull" });
            return Deferred.await(settle);
        }),
        close: Effect.sync(() => {
            if (ended) return;
            if (death.cause === undefined) post({ kind: "cancel" });
            end();
            finish(Exit.succeed(null));
        }),
    };
};

/** Opens a worker and its engine in the current scope. */
export const openWorker = (
    createWorker: () => Worker,
    endpoint: string,
    options: ConnectionOptions | undefined,
    left: Running,
): Effect.Effect<NativeEngine, SurrealConnectError, Scope.Scope> =>
    Effect.gen(function* () {
        const failed = (cause: unknown) => new SurrealConnectError({ attempts: 1, cause });
        const worker = yield* Effect.acquireRelease(
            Effect.try({ try: createWorker, catch: failed }),
            (opened) => Effect.sync(() => opened.terminate()),
        );

        const pending = new Map<number, Deferred.Deferred<unknown, NativeRejection>>();
        let count = 0;
        const death: Death = { cause: undefined, waiting: new Set() };

        const onMessage = (event: MessageEvent) => {
            // type assertion: the worker posts only the replies of `protocol.ts` on its own port.
            const reply = event.data as WorkerReply;
            const settle = pending.get(reply.id);
            if (settle === undefined) return;
            pending.delete(reply.id);
            Deferred.doneUnsafe(
                settle,
                reply.ok ? Exit.succeed(reply.value) : Exit.fail(rejected(reply.error)),
            );
        };
        /**
         * A worker that failed to load or died answers nothing: the death is latched, and every
         * waiting request and frame pull fails with it.
         */
        const onError = (event: Event) => {
            const rejection =
                death.cause ?? rejected(event instanceof ErrorEvent ? event.message : event.type);
            death.cause = rejection;
            for (const settle of pending.values()) {
                Deferred.doneUnsafe(settle, Exit.fail(rejection));
            }
            pending.clear();
            for (const fail of [...death.waiting]) fail(rejection);
        };
        yield* Effect.acquireRelease(
            Effect.sync(() => {
                worker.addEventListener("message", onMessage);
                worker.addEventListener("error", onError);
            }),
            () =>
                Effect.sync(() => {
                    worker.removeEventListener("message", onMessage);
                    worker.removeEventListener("error", onError);
                    const closed = rejected("the worker was closed");
                    for (const settle of pending.values()) {
                        Deferred.doneUnsafe(settle, Exit.fail(closed));
                    }
                    pending.clear();
                    // A frame pull still waiting is answered by nobody now: it fails too.
                    for (const fail of [...death.waiting]) fail(closed);
                }),
        );

        /** One request and its answer, of the type its kind has. */
        const ask = <Kind extends RequestKind>(
            kind: Kind,
            request: Requests[Kind],
            transfer: Array<Transferable> = [],
        ): Effect.Effect<Answers[Kind], NativeRejection> =>
            Effect.acquireUseRelease(
                Effect.suspend(() => {
                    // A dead worker is asked nothing: the request fails at once, with the death.
                    if (death.cause !== undefined) return Effect.fail(death.cause);
                    count += 1;
                    const settle = Deferred.makeUnsafe<unknown, NativeRejection>();
                    pending.set(count, settle);
                    worker.postMessage({ ...request, id: count, kind }, transfer);
                    return Effect.succeed({ id: count, settle });
                }),
                ({ settle }) =>
                    Effect.map(
                        Deferred.await(settle),
                        // type assertion: the worker answers a request of this kind with `Answers[Kind]`.
                        (value) => value as Answers[Kind],
                    ),
                ({ id }) => Effect.sync(() => pending.delete(id)),
            );

        const version = yield* Effect.acquireRelease(
            Effect.mapError(ask("connect", { endpoint, options }), (rejection) =>
                failed(rejection.cause),
            ),
            // A close that ended a call the worker's engine still runs does not wait for the
            // engine's close, which waits for that call: the worker is terminated next.
            () => release(left, Effect.asVoid(ask("close", {})), closeLimit),
            // The worker and its listeners are already scoped. While the
            // handshake waits, interruption can terminate the worker directly.
            { interruptible: true },
        );

        const native: NativeEngine = {
            version,
            execute: (payload) => ask("execute", { payload }),
            queryStream: (payload) =>
                Effect.suspend(() => {
                    const { port1, port2 } = new MessageChannel();
                    // The reader of the frames is made once the worker opened the query: one
                    // made before would stay among the readers a death fails, though the query
                    // never opened.
                    return Effect.map(
                        Effect.onExit(
                            ask("query-stream", { payload, port: port2 }, [port2]),
                            (exit) =>
                                Exit.isFailure(exit)
                                    ? Effect.sync(() => port1.close())
                                    : Effect.void,
                        ),
                        () => framesOf(port1, death),
                    );
                }),
            notification: ask("notification", {}),
            import: (text) => Effect.asVoid(ask("import", { input: text })),
            export: (options) => ask("export", { config: options }),
        };
        return native;
    });

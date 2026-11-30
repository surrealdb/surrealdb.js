/**
 * The WebSocket adapter: one socket, owned by one scope.
 *
 * Ported from 2.2.2 `packages/sdk/src/engine/websocket.ts:756-959` (`createSocket`,
 * `parseBuffer`). What changes is ownership:
 *
 * - The socket and every listener on it are acquired with `Effect.acquireRelease` in the scope of
 *   the attempt, so no listener can outlive its socket (2.x issue #751). The finalizers run in
 *   reverse: the listeners are removed, and then the socket is closed.
 * - Closing the scope ends the attempt at once. The release closes the socket and does not wait
 *   for the peer's close event, which in #750 took 60 seconds to come.
 * - Once the socket has ended, for any reason, its listeners deliver nothing more, even before
 *   the scope closes.
 *
 * The callbacks are plain synchronous functions. A frame is handed to the receiver in the same
 * turn as the socket's event, so the synchronous section (decision 18) runs without a fiber per
 * message.
 */
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { SurrealConnectError } from "../errors.ts";
import type { WebSocketUrl } from "../Url.ts";
import { exactBuffer } from "./bytes.ts";
import {
    type Formats,
    type Ladder,
    learn,
    type Offer,
    offers,
    type Subprotocol,
    settled,
} from "./protocols.ts";

/**
 * The events the adapter listens to. `ping` is a server's protocol ping, which Node's and Bun's
 * sockets report and a browser's never does; listening for it costs nothing where it never comes
 * (`websocket.ts:782-803`).
 */
export type SocketEventType = "open" | "close" | "error" | "message" | "ping";

/** What the adapter reads of an event: a message's data and a close event's code. */
export interface SocketEvent {
    readonly data?: unknown;
    readonly code?: unknown;
}

/**
 * The part of a WebSocket the adapter uses. The global `WebSocket` of a browser, of Node 22 and
 * of Bun has this shape, and so can a test's socket.
 */
export interface SocketLike {
    readonly protocol: string;
    readonly readyState: number;
    binaryType: string;
    send(data: ArrayBuffer): void;
    close(): void;
    addEventListener(type: SocketEventType, listener: (event: SocketEvent) => void): void;
    removeEventListener(type: SocketEventType, listener: (event: SocketEvent) => void): void;
}

/** Makes a socket that offers these subprotocols. It may throw, as `new WebSocket` may. */
export type Dial = (url: WebSocketUrl, offer: Offer) => SocketLike;

/** The global `WebSocket`, as 2.2.2 uses it when no implementation is given. */
export const globalDial: Dial = (url, offer) => new WebSocket(url, [...offer]);

/** Why a socket ended. The first reason given is the one kept. */
export type SocketEnd =
    /** The socket's close event came. */
    | { readonly kind: "closed"; readonly code: number | undefined }
    /** An error event came after the socket had opened. */
    | { readonly kind: "errored" }
    /** A `send` threw (decision 18). */
    | { readonly kind: "send-failed"; readonly cause: unknown }
    /** The heartbeat's pong did not come in time (decision 16, #750). */
    | { readonly kind: "pong-missing" }
    /** The server answered the heartbeat's ping with an error. */
    | { readonly kind: "ping-failed" }
    /** The scope that owns the socket closed. */
    | { readonly kind: "released" };

/** A frame from the server. Only binary data can be read; anything else is reported as it is. */
export type Frame =
    | { readonly kind: "bytes"; readonly bytes: Uint8Array }
    | { readonly kind: "unreadable"; readonly data: unknown };

/**
 * A handler of the adapter's callbacks. It returns `undefined`, so an async function, or one that
 * returns an Effect to be run later, does not fit: the work is done in the callback's own turn.
 */
export type Handler<A> = (value: A) => undefined;

/** An open socket. Nothing here outlives the scope it was opened in. */
export interface Socket {
    /** The subprotocol the server picked, from those offered. */
    readonly protocol: Subprotocol;
    /** Hands a frame to the socket. It may throw: the caller treats that as the socket ending. */
    readonly send: Handler<Uint8Array>;
    /**
     * Sets the one receiver of frames. Frames that came before it was set are handed to it first,
     * in order. A socket that has ended hands over nothing.
     */
    readonly receive: Handler<Handler<Frame>>;
    /** Ends the socket at once and closes it, without waiting for the peer. */
    readonly end: Handler<SocketEnd>;
    /**
     * Sets the one handler of the server's protocol pings, each of which shows the socket alive.
     * A socket that has ended reports none.
     */
    readonly onPing: Handler<Handler<undefined>>;
    /**
     * Sets the one handler of the socket's end, called in the turn it ends, or at once if it has
     * ended already. The owner learns of the end without waiting for a fiber to run.
     */
    readonly onEnd: Handler<Handler<SocketEnd>>;
    /** Completes with the first reason the socket ended. */
    readonly ended: Effect.Effect<SocketEnd>;
}

/** The ready states of the WebSocket standard that can still be closed. */
const CONNECTING = 0;
const OPEN = 1;

/**
 * Asks the socket to close, and never waits for it. A socket that is closing or closed already is
 * left alone, and an implementation that throws from `close` is ignored: the socket is let go of
 * either way.
 */
const closeQuietly = (socket: SocketLike): undefined => {
    if (socket.readyState !== CONNECTING && socket.readyState !== OPEN) return undefined;
    try {
        socket.close();
    } catch {
        // The socket is released whatever its implementation does here.
    }
    return undefined;
};

/** Reads a message's data as bytes, as 2.2.2 reads it (`websocket.ts:949-959`). */
const frameOf = (data: unknown): Frame =>
    data instanceof Uint8Array
        ? { kind: "bytes", bytes: data }
        : data instanceof ArrayBuffer
          ? { kind: "bytes", bytes: new Uint8Array(data) }
          : { kind: "unreadable", data };

const connectError = (cause: unknown): SurrealConnectError =>
    new SurrealConnectError({ attempts: 1, cause });

/**
 * Opens one socket that offers `offer`, in the scope of the caller, and waits until it opens.
 *
 * Fails with `SurrealConnectError` when the socket cannot be made, or when it errors or closes
 * before it opens. Its `attempts` is 1: the supervisor counts attempts. Closing the scope at any
 * point, while it waits to open included, removes every listener and closes the socket.
 */
export const open = (
    dial: Dial,
    url: WebSocketUrl,
    offer: Offer,
): Effect.Effect<Socket, SurrealConnectError, Scope.Scope> =>
    Effect.gen(function* () {
        const raw = yield* Effect.acquireRelease(
            Effect.try({ try: () => dial(url, offer), catch: connectError }),
            (socket) => Effect.sync(() => closeQuietly(socket)),
        );

        // Frames must arrive as bytes. The type is set rather than one unwanted value corrected:
        // React Native leaves it uninitialised (`websocket.ts:770-775`).
        if (raw.binaryType !== "arraybuffer") raw.binaryType = "arraybuffer";

        const opened = Deferred.makeUnsafe<Subprotocol, SurrealConnectError>();
        const ended = Deferred.makeUnsafe<SocketEnd>();
        let receiver: Handler<Frame> | undefined;
        let endedWith: SocketEnd | undefined;
        let onEnd: Handler<SocketEnd> | undefined;
        let onPing: Handler<undefined> | undefined;
        const early: Array<Frame> = [];

        /** True until the socket has ended. A listener of an ended socket does nothing. */
        const live = (): boolean => !Deferred.isDoneUnsafe(ended);

        const end: Handler<SocketEnd> = (why) => {
            if (!Deferred.doneUnsafe(ended, Exit.succeed(why))) return undefined;
            endedWith = why;
            // A socket that ended before it opened fails the wait for it to open.
            Deferred.doneUnsafe(opened, Exit.fail(connectError(why)));
            closeQuietly(raw);
            return onEnd?.(why);
        };

        /**
         * Adds one listener, and removes it when the scope closes. The release is registered with
         * the listener, so a listener is never left on the socket, whatever fails after it.
         */
        const listen = (type: SocketEventType, listener: (event: SocketEvent) => undefined) =>
            Effect.acquireRelease(
                Effect.sync(() => raw.addEventListener(type, listener)),
                () => Effect.sync(() => raw.removeEventListener(type, listener)),
            );

        yield* listen("open", () => {
            if (!live()) return undefined;
            Deferred.doneUnsafe(opened, Exit.succeed(settled(offer, raw.protocol)));
            return undefined;
        });
        yield* listen("error", (event) => {
            if (!live()) return undefined;
            // Before the socket opened, an error fails the dial. After it, the socket is ended at
            // once: the close event that usually follows is not waited for.
            Deferred.doneUnsafe(opened, Exit.fail(connectError(event)));
            return end({ kind: "errored" });
        });
        yield* listen("close", (event) => {
            if (!live()) return undefined;
            return end({
                kind: "closed",
                code: typeof event.code === "number" ? event.code : undefined,
            });
        });
        yield* listen("ping", () => {
            if (!live()) return undefined;
            return onPing?.(undefined);
        });

        yield* listen("message", (event) => {
            if (!live()) return undefined;
            const frame = frameOf(event.data);
            if (receiver === undefined) early.push(frame);
            else receiver(frame);
            return undefined;
        });

        // Registered after the listeners, so it runs before they are removed: the socket is ended
        // first, and nothing a listener hears while the scope closes is delivered.
        yield* Effect.addFinalizer(() => Effect.sync(() => end({ kind: "released" })));

        const protocol = yield* Deferred.await(opened);

        return {
            protocol,
            send: (frame) => {
                raw.send(exactBuffer(frame));
                return undefined;
            },
            receive: (handler) => {
                receiver = handler;
                while (early.length > 0 && live()) {
                    const frame = early.shift();
                    if (frame !== undefined) handler(frame);
                }
                early.length = 0;
                return undefined;
            },
            end,
            onPing: (handler) => {
                onPing = handler;
                return undefined;
            },
            onEnd: (handler) => {
                onEnd = handler;
                return endedWith === undefined ? undefined : handler(endedWith);
            },
            ended: Deferred.await(ended),
        } satisfies Socket;
    });

/**
 * What earlier attempts of one connection learned about the ladder. The supervisor holds one for
 * the life of the connection, and each attempt updates it.
 */
export interface LadderState {
    ladder: Ladder;
}

/**
 * One connection attempt: each offer of the ladder in turn, until a socket opens
 * (`websocket.ts:168-198`). Each offer is tried in a scope of its own, forked from the caller's,
 * which is closed as soon as that offer fails, so a socket that did not open is let go of before
 * the next is made. The socket that opens stays in its scope, which the caller's scope owns.
 *
 * What the attempt teaches the ladder is kept whether or not a socket opened, so the next attempt
 * does not offer `shaped` again after a handshake offering it failed. Fails with the error of the
 * last offer tried.
 */
export const dial = (
    make: Dial,
    url: WebSocketUrl,
    formats: Formats,
    state: LadderState,
): Effect.Effect<Socket, SurrealConnectError, Scope.Scope> =>
    Effect.gen(function* () {
        const parent = yield* Effect.scope;
        const ladder = state.ladder;
        let last = connectError("no subprotocol to offer");
        for (const offer of offers(formats, ladder)) {
            const own = yield* Scope.fork(parent);
            const exit = yield* Effect.exit(Scope.provide(open(make, url, offer), own));
            if (Exit.isSuccess(exit)) {
                state.ladder = learn(formats, ladder, offer);
                return exit.value;
            }
            yield* Scope.close(own, exit);
            const failure = Exit.findErrorOption(exit);
            // An interruption or a defect is not a failed offer: it ends the attempt as it is.
            if (failure._tag === "None") return yield* Effect.failCause(exit.cause);
            last = failure.value;
        }
        state.ladder = learn(formats, ladder, undefined);
        return yield* Effect.fail(last);
    });

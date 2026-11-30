/**
 * Type tests of the WebSocket adapter and the subprotocol ladder. Nothing here runs.
 *
 * The adapter's modules are internal: they are not exported from `surrealdb`, so these tests
 * import them by path, and `bun run v3:types:built` checks them against the source as well.
 */
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type { SurrealConnectError } from "../../../../sdk/src/errors.ts";
import type { Offer } from "../../../../sdk/src/internal/protocols.ts";
import {
    type Dial,
    type Frame,
    type Handler,
    open,
    type Socket,
} from "../../../../sdk/src/internal/socket.ts";

declare const dial: Dial;
declare const later: Effect.Effect<void>;

// ---- What is allowed.

export const opened: Effect.Effect<Socket, SurrealConnectError, Scope.Scope> = open(
    dial,
    "ws://127.0.0.1:8000/rpc",
    ["cbor.2", "cbor"],
);

export const inTurn: Handler<Frame> = () => undefined;

// ---- A socket lives in a scope.

// @ts-expect-error opening a socket needs a scope, which owns it and every listener on it
export const withoutScope: Effect.Effect<Socket, SurrealConnectError> = open(dial, "ws://x/rpc", [
    "cbor",
]);

// @ts-expect-error the adapter takes a WebSocket address only
export const httpAddress = open(dial, "http://127.0.0.1:8000/rpc", ["cbor"]);

// ---- A handler does its work in the callback's own turn.

// @ts-expect-error an async handler would leave the work for a later turn
export const asyncHandler: Handler<Frame> = async () => undefined;

// @ts-expect-error a handler that returns an Effect leaves the work for whoever runs it
export const deferredHandler: Handler<Frame> = () => later;

// ---- An offer names one subprotocol or more, of those this client speaks.

// @ts-expect-error a socket offers at least one subprotocol
export const emptyOffer: Offer = [];

// @ts-expect-error json is not a subprotocol this client speaks
export const unknownProtocol: Offer = ["json"];

/**
 * Type tests of the layers of the WebSocket and HTTP transports (decisions 30 and 34). Nothing
 * here runs.
 *
 * Each layer is checked against the contract's published type with `Transport.Channels`, one
 * channel at a time, so the failing channel is named: the WebSocket layer provides the transport
 * and every capability, the HTTP layer the transport alone, and neither fails or needs anything.
 */
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import type * as Stream from "effect/Stream";
import type * as Types from "effect/Types";
import type { LiveQueryId } from "../../../../sdk/src/Brand.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import type {
    SurrealLiveClosedError,
    SurrealUnsupportedFeatureError,
    SurrealUsageError,
} from "../../../../sdk/src/errors.ts";
import type { CallError } from "../../../../sdk/src/internal/calls.ts";
import { HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import type {
    Channels,
    HttpTransportLayer,
    LiveBuffer,
    RestoredAuthentication,
    SurrealTransport,
    WebSocketTransportLayer,
} from "../../../../sdk/src/transport/Transport.ts";
import {
    type StreamChunk,
    type WebSocketConnection,
    WebSocketTransport,
} from "../../../../sdk/src/transport/WebSocket.ts";

const webSocket = WebSocketTransport.layer("wss://db.example.com/rpc");
const http = HttpTransport.layer("https://db.example.com");

// ---- Each layer is exactly its published type, channel by channel.

export const webSocketLayer: {
    readonly provides: Types.Equals<
        Channels<typeof webSocket>[0],
        SurrealTransport | Capability.All
    >;
    readonly fails: Types.Equals<Channels<typeof webSocket>[1], never>;
    readonly needs: Types.Equals<Channels<typeof webSocket>[2], never>;
    readonly published: Types.Equals<typeof webSocket, WebSocketTransportLayer>;
} = { provides: true, fails: true, needs: true, published: true };

export const httpLayer: {
    readonly provides: Types.Equals<
        Channels<typeof http>[0],
        SurrealTransport | Capability.Endpoints | Capability.Transfer
    >;
    readonly fails: Types.Equals<Channels<typeof http>[1], never>;
    readonly needs: Types.Equals<Channels<typeof http>[2], never>;
    readonly published: Types.Equals<typeof http, HttpTransportLayer>;
} = { provides: true, fails: true, needs: true, published: true };

// ---- What a capability needs is met by the WebSocket layer, and not by the HTTP layer.

declare const id: LiveQueryId;
const watching = Effect.gen(function* () {
    const live = yield* Capability.Live;
    return live.notifications(id);
});

export const overWebSocket: Effect.Effect<
    Stream.Stream<unknown, SurrealLiveClosedError>,
    never,
    never
> = Effect.provide(watching, webSocket);

// @ts-expect-error HTTP has no live queries: the capability stays a requirement
export const overHttp: Effect.Effect<unknown, never, never> = Effect.provide(watching, http);

// ---- The options of each layer are its own (decision 34).

export const reconnecting = WebSocketTransport.layer("wss://db.example.com/rpc", {
    reconnect: Schedule.recurs(3),
});

export const httpReconnect = HttpTransport.layer("https://db.example.com", {
    // @ts-expect-error HTTP has no connection to lose, so its layer takes no reconnect schedule
    reconnect: Schedule.recurs(3),
});

// @ts-expect-error the WebSocket layer takes a WebSocket address
export const httpToWebSocket = WebSocketTransport.layer("https://db.example.com");

// ---- What a reader of a streamed query and of a live query can fail with.

declare const connection: WebSocketConnection;

const unchecked = connection.stream({ method: "query", params: ["RETURN 1"] });
declare const refusal: SurrealUsageError;
const checked = connection.stream(
    { method: "query", params: ["RETURN 1"] },
    { recheck: () => refusal },
);

export const exactStream: Types.Equals<
    Stream.Error<typeof unchecked>,
    CallError | SurrealUnsupportedFeatureError
> = true;

/** A stream that carries a check can fail with the check's error too, and with nothing else. */
export const exactCheckedStream: Types.Equals<
    Stream.Error<typeof checked>,
    CallError | SurrealUnsupportedFeatureError | SurrealUsageError
> = true;

export const streamElements: Types.Equals<Stream.Success<typeof unchecked>, StreamChunk> = true;

export const exactLive: Types.Equals<
    Stream.Error<ReturnType<WebSocketConnection["notifications"]>>,
    SurrealLiveClosedError
> = true;

/** A failed statement of a stream carries a tagged error, not the connection's raw report. */
export const failedChunk: Extract<
    StreamChunk,
    { readonly kind: "failed" }
>["error"]["_tag"] extends `Surreal${string}Error`
    ? true
    : false = true;

// @ts-expect-error a live buffer's strategy is one of the three of decision 13
export const unknownStrategy: LiveBuffer = { capacity: 10, strategy: "drop-oldest" };

// @ts-expect-error a live query is read by its branded id, not by a plain string
export const plainId = connection.notifications("0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f70");

/** How a restore authenticated a session is one of four, and nothing else. */
export const restoredWays: Types.Equals<
    RestoredAuthentication,
    "token" | "credentials" | "refresh" | "unauthenticated"
> = true;

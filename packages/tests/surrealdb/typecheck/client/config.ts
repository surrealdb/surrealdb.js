/**
 * The configuration of each layer, against the real declarations (decision 34: an option that
 * means nothing for a transport is absent from its configuration). Nothing here runs.
 *
 * - `layerWebSocket` takes the WebSocket transport's own options (2.2.2's `websocketImpl`,
 *   `pingInterval`, `pongTimeout`, `versionCheck`), `layerHttp` the HTTP transport's (`fetchImpl`),
 *   and `Surreal.layer`, over a transport built elsewhere, neither.
 * - The versions of decision 8 are exported as 2.2.2 has them.
 * - 2.2.2's tags `s`, `d`, `r` and `u` are not: they passed their values as one array (D36), and a
 *   value has its own constructor.
 */

import {
    type Capability,
    isVersionSupported,
    MAXIMUM_VERSION,
    MINIMUM_VERSION,
    Surreal,
} from "@surrealdb/effect";
import type { Layer, Types } from "effect";
import * as Schedule from "effect/Schedule";

declare const wsUrl: `ws://${string}`;
declare const httpUrl: `http://${string}`;

export const websocket = Surreal.layerWebSocket(wsUrl, {
    transport: { heartbeat: { interval: 5_000, timeout: 1_000 }, checkVersion: false },
});
/** The WebSocket layer with its own options still provides the client and the four capabilities. */
export const websocketProvides: Types.Equals<
    Layer.Success<typeof websocket>,
    Surreal | Capability.All
> = true;
export const http = Surreal.layerHttp(httpUrl, { transport: { fetch: globalThis.fetch } });
export const supported: boolean = isVersionSupported(
    "surrealdb-3.3.4",
    MINIMUM_VERSION,
    MAXIMUM_VERSION,
);

const heartbeat = { interval: 1, timeout: 1 };
// @ts-expect-error HTTP has no heartbeat: its transport options have none
export const httpHeartbeat = Surreal.layerHttp(httpUrl, { transport: { heartbeat } });

// @ts-expect-error a WebSocket has no fetch
export const wsFetch = Surreal.layerWebSocket(wsUrl, { transport: { fetch: globalThis.fetch } });

// @ts-expect-error the client over a transport built elsewhere takes no transport options
export const layerWithTransport = Surreal.layer({ transport: { heartbeat } });

// @ts-expect-error the transport built elsewhere has its own schedule: `layer` takes none (N24)
export const layerWithReconnect = Surreal.layer({ reconnect: Schedule.recurs(0) });

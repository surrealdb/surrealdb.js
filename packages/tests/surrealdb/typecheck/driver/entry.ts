/**
 * Type tests of what the driver wires into the core's entry: the transport layers of decision 15,
 * exported with exactly the shapes the contract declares. Nothing here runs.
 */

import {
    type Capability,
    HttpTransport,
    type SurrealTransport,
    type Transport,
    type WebSocketTransport,
} from "@surrealdb/effect";
import type * as Layer from "effect/Layer";
import type * as Schedule from "effect/Schedule";

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

export const webSocketIsTheContracts: Equals<
    typeof WebSocketTransport,
    Transport.WebSocketTransportShape
> = true;
export const httpIsTheContracts: Equals<typeof HttpTransport, Transport.HttpTransportShape> = true;

/** The WebSocket layer gives every capability; the HTTP layer gives none of them. */
export const webSocketGivesAll: Equals<
    Layer.Success<ReturnType<typeof WebSocketTransport.layer>>,
    SurrealTransport | Capability.All
> = true;
export const httpGivesNone: Equals<
    Layer.Success<ReturnType<typeof HttpTransport.layer>>,
    SurrealTransport | Capability.Endpoints | Capability.Transfer
> = true;

declare const schedule: Schedule.Schedule<unknown>;

// @ts-expect-error a WebSocket address is not an HTTP address
HttpTransport.layer("ws://127.0.0.1:8000/rpc");
// @ts-expect-error HTTP has no connection to lose, so it takes no reconnect schedule
HttpTransport.layer("http://127.0.0.1:8000/rpc", { reconnect: schedule });

/**
 * `SurrealConfig.reconnect` is the WebSocket transport's `ReconnectSchedule`: a schedule whose
 * input is the last attempt's failure, or `undefined`. One that needs any other input does not
 * compile at the client's configuration either, as it does not at the transport's. Nothing here
 * runs.
 */

import { Surreal, type SurrealConfig, type WebSocketOptions } from "@surrealdb/effect";
import type { Types } from "effect";
import * as Schedule from "effect/Schedule";

type ReconnectSchedule = NonNullable<WebSocketOptions["reconnect"]>;

declare const wsUrl: `ws://${string}`;

export const sameType: Types.Equals<
    NonNullable<SurrealConfig["reconnect"]>,
    ReconnectSchedule
> = true;

void Surreal.layerWebSocket(wsUrl, { reconnect: Schedule.recurs(3) });

declare const needsText: Schedule.Schedule<unknown, string>;
// @ts-expect-error a reconnect schedule is given the last failure, never a string
void Surreal.layerWebSocket(wsUrl, { reconnect: needsText });

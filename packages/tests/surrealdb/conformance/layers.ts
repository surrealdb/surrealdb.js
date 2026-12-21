/**
 * The client's layers, as the conformance driver reaches them.
 *
 * `SurrealLayers` declares `Surreal.layerWebSocket` and `Surreal.layerHttp`, and the `client`
 * lane gives `Surreal` them. Until it does, there is nothing to connect with, and the driver
 * answers `connect` with `Unsupported`, so the runner skips every scenario rather than fail it.
 *
 * The type of `committedLayers` follows the code: while `Surreal` lacks the layers it is
 * `undefined`. Once `typeof Surreal` has them, `undefined` no longer fits and this file stops
 * compiling until the line reads `= Surreal`. So the driver cannot stay switched off by mistake
 * after the layers land.
 */
import { Surreal, type SurrealLayers } from "@surrealdb/effect";

/** True once `Surreal` carries the layers `SurrealLayers` declares. */
export type LayersLanded = typeof Surreal extends SurrealLayers ? true : false;

export const committedLayers: LayersLanded extends true ? SurrealLayers : undefined = Surreal;

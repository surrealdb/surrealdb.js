/**
 * The transport's types that the facade's calls give, by the names the core's `Transport` gives
 * them, so a Promise program writes `Transport.Restored` with `import type { Transport } from
 * "surrealdb"`. Types only: a program that builds a transport is an Effect program, and imports
 * the core's.
 *
 * A token in them is the facade's own `AccessToken` or `RefreshToken`, as every token the facade
 * gives is.
 */

import type { Transport as Core } from "@surrealdb/effect";
import type { AccessToken, RefreshToken } from "./secret.ts";

/** The connection's state. */
export type ConnectionStatus = Core.ConnectionStatus;

/** Why an attempt to connect failed. */
export type ReadyFailure = Core.ReadyFailure;

/** How a session was authenticated again on a new connection. */
export type RestoredAuthentication = Core.RestoredAuthentication;

/** Why one way of authenticating a session again did not work. */
export type RestoreRefusal = Core.RestoreRefusal;

/** A restore call the server refused, and what the transport stopped restoring for it. */
export type DroppedRestore = Core.DroppedRestore;

/** One chunk of a query's stream, as the server sends it. */
export type StreamChunk = Core.StreamChunk;

/**
 * One session restored on a new connection, before the calls that waited were released, as the
 * core's `Transport.Restored`, with the facade's tokens.
 */
export interface Restored extends Omit<Core.Restored, "access" | "refresh"> {
    /** The session's access token from this restore on, when it signed the session in again. */
    readonly access?: AccessToken;
    readonly refresh?: RefreshToken | undefined;
}

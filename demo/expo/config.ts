import { Database, isWebSocketUrl, Namespace, type WebSocketUrl } from "@surrealdb/effect";
import * as Redacted from "effect/Redacted";
import { Platform } from "react-native";

/**
 * Connection settings for the demo.
 *
 * `EXPO_PUBLIC_*` variables are inlined into the bundle by `babel-preset-expo` at build
 * time; they are not read from the environment at runtime. Changing one therefore requires
 * restarting Metro with a cleared cache:
 *
 *     EXPO_PUBLIC_SURREAL_URL=ws://192.168.1.20:8000 bun run demo:expo -- --clear
 */

/**
 * `localhost` is only correct in the iOS simulator, which shares the host machine's
 * loopback interface.
 *
 * - Android emulator: the host's loopback is reachable as `10.0.2.2`.
 * - Physical device (either platform): `localhost` is the phone itself, so you must use the
 *   host machine's LAN address. That cannot be guessed here - set `EXPO_PUBLIC_SURREAL_URL`.
 */
const DEFAULT_HOST = Platform.OS === "android" ? "10.0.2.2" : "localhost";

const configuredUrl = process.env.EXPO_PUBLIC_SURREAL_URL ?? `ws://${DEFAULT_HOST}:8000/rpc`;

/**
 * The SurrealDB RPC endpoint. Only a `ws://` or `wss://` address is accepted: live queries need
 * the WebSocket transport. A wrong scheme falls back to the default, and the UI shows the
 * address in use.
 */
export const SURREAL_URL: WebSocketUrl = isWebSocketUrl(configuredUrl)
    ? configuredUrl
    : `ws://${DEFAULT_HOST}:8000/rpc`;

/** The namespace the demo writes to. */
export const SURREAL_NAMESPACE = Namespace(process.env.EXPO_PUBLIC_SURREAL_NAMESPACE ?? "demo");

/** The database the demo writes to. */
export const SURREAL_DATABASE = Database(process.env.EXPO_PUBLIC_SURREAL_DATABASE ?? "demo");

/** The table the demo upserts into and runs its live query against. */
export const DEMO_TABLE = "demo_items";

/**
 * Root credentials matching the `surreal start` command in the README.
 *
 * These are inlined into the JavaScript bundle, exactly like the URL above. That is fine
 * for a throwaway local demo and unacceptable for anything shipped: a real app
 * authenticates with a record access method or a token minted by your own backend, never with
 * root credentials compiled into the client.
 *
 * It is a provider, not a value: the client asks it again after a reconnect whose token is no
 * longer valid.
 */
export const SURREAL_CREDENTIALS = () => ({
    username: process.env.EXPO_PUBLIC_SURREAL_USERNAME ?? "root",
    password: Redacted.make(process.env.EXPO_PUBLIC_SURREAL_PASSWORD ?? "root"),
});

/**
 * The client's layers (decisions 23, 30 and 34) and what the entry does not show (decision 35).
 * Nothing here runs.
 *
 * Each layer's three channels are asserted with equality: what it provides, what starting it can
 * fail with, and what it needs. A program over HTTP that needs a capability does not compile
 * where it is run, and the client's internals, the route, the state kept of a session and the
 * implementations of its calls, are not exported, so a caller cannot reach state it could write.
 *
 * `layerConfig` reads its address from Effect `Config`, so its capabilities follow the address's
 * type: a `Config<WebSocketUrl>` gives the WebSocket's, a `Config<HttpUrl>` HTTP's, and an
 * address read as text the two both have. What it reads keeps its type: a namespace is a
 * `Namespace`, and a password is `Redacted`.
 */

import {
    type Capability,
    type ConfigLayerFailure,
    Database,
    type HttpUrl,
    Namespace,
    type StartupFailure,
    Surreal,
    type SurrealConfig,
    type SurrealTransport,
    type WebSocketUrl,
} from "@surrealdb/effect";
import { Config, Effect, Layer, Schedule, Schema, Stream, type Types } from "effect";

const ws = Surreal.layerWebSocket("ws://localhost:8000/rpc");
const http = Surreal.layerHttp("http://localhost:8000/rpc");
const any = Surreal.layer();

export const channels: {
    readonly webSocket: Types.Equals<
        Layer.Success<typeof ws> | Layer.Error<typeof ws> | Layer.Services<typeof ws>,
        Surreal | Capability.All | StartupFailure
    >;
    readonly webSocketNeeds: Types.Equals<Layer.Services<typeof ws>, never>;
    readonly webSocketError: Types.Equals<Layer.Error<typeof ws>, StartupFailure>;
    readonly http: Types.Equals<
        Layer.Success<typeof http>,
        Surreal | Capability.Endpoints | Capability.Transfer
    >;
    readonly httpError: Types.Equals<Layer.Error<typeof http>, StartupFailure>;
    readonly httpNeeds: Types.Equals<Layer.Services<typeof http>, never>;
    readonly anySuccess: Types.Equals<Layer.Success<typeof any>, Surreal>;
    readonly anyError: Types.Equals<Layer.Error<typeof any>, StartupFailure>;
    readonly anyNeeds: Types.Equals<Layer.Services<typeof any>, SurrealTransport>;
} = {
    webSocket: true,
    webSocketNeeds: true,
    webSocketError: true,
    http: true,
    httpError: true,
    httpNeeds: true,
    anySuccess: true,
    anyError: true,
    anyNeeds: true,
};

const rows = Effect.gen(function* () {
    const db = yield* Surreal;
    return yield* Stream.runCollect(db.queryRows("SELECT * FROM person"));
});
const second = Effect.scoped(
    Effect.gen(function* () {
        const db = yield* Surreal;
        return yield* db.newSession();
    }),
);

/** Over WebSocket, streamed rows and a second session have what they need. */
export const overWebSocket: readonly [
    Effect.Effect<unknown, unknown>,
    Effect.Effect<unknown, unknown>,
] = [Effect.provide(rows, ws), Effect.provide(second, ws)];

// @ts-expect-error HTTP streams no rows: nothing provides `Capability.Streaming`
export const rowsOverHttp: Effect.Effect<unknown, unknown> = Effect.provide(rows, http);

// @ts-expect-error HTTP has one session: nothing provides `Capability.Sessions`
export const sessionOverHttp: Effect.Effect<unknown, unknown> = Effect.provide(second, http);

// @ts-expect-error the HTTP layer takes no reconnect schedule: there is no connection to lose
export const reconnectOverHttp = Surreal.layerHttp("http://localhost:8000/rpc", { reconnect: {} });

/** The WebSocket layer takes the whole configuration. */
export const configured: SurrealConfig = { startup: "background", requestTimeout: "5 seconds" };
export const configuredWebSocket = Surreal.layerWebSocket("ws://localhost:8000/rpc", configured);

// @ts-expect-error a layer cannot be given a start that is neither of the two
export const badStart = Surreal.layerWebSocket("ws://localhost:8000/rpc", { startup: "lazy" });

// The client's internals are not exported: what a session keeps cannot be reached or written.
// @ts-expect-error the state kept of a session is not exported
export type NoSessionState = import("@surrealdb/effect").SessionState;
// @ts-expect-error nor the route a call is sent on
export type NoRoute = import("@surrealdb/effect").Route;
// @ts-expect-error nor the implementation of the calls, which takes a route
export type NoQueryable = typeof import("@surrealdb/effect").queryable;
// @ts-expect-error nor the implementation of `execute`
export type NoExecuteOn = typeof import("@surrealdb/effect").executeOn;

/** Merging a transport's layer keeps its capabilities; the client over it adds none. */
declare const transport: Layer.Layer<SurrealTransport | Capability.All>;
const merged = Layer.provideMerge(any, transport);
export const mergedKeeps: Types.Equals<
    Layer.Success<typeof merged>,
    Surreal | SurrealTransport | Capability.All
> = true;

// ---------------------------------------------------------------------------------------------
// `layerConfig`: the address, the selection and the user read from Effect `Config`
// ---------------------------------------------------------------------------------------------

declare const webSocketAddress: Config.Config<WebSocketUrl>;
declare const httpAddress: Config.Config<HttpUrl>;
const selection = {
    namespace: Config.String("SURREAL_NAMESPACE").pipe(Config.map(Namespace)),
    database: Config.String("SURREAL_DATABASE").pipe(Config.map(Database)),
    user: Config.all({
        username: Config.String("SURREAL_USER"),
        password: Config.Redacted("SURREAL_PASS"),
    }),
};
const fromWebSocket = Surreal.layerConfig({ url: webSocketAddress, ...selection });
const fromHttp = Surreal.layerConfig({ url: httpAddress, ...selection });
const fromText = Surreal.layerConfig({ url: Config.String("SURREAL_URL"), ...selection });
/** The whole read from one `Config`. */
const fromOne = Surreal.layerConfig(Config.all({ url: Config.String("SURREAL_URL") }));

export const configChannels: {
    readonly webSocket: Types.Equals<Layer.Success<typeof fromWebSocket>, Surreal | Capability.All>;
    readonly webSocketError: Types.Equals<Layer.Error<typeof fromWebSocket>, ConfigLayerFailure>;
    readonly webSocketNeeds: Types.Equals<Layer.Services<typeof fromWebSocket>, never>;
    readonly http: Types.Equals<
        Layer.Success<typeof fromHttp>,
        Surreal | Capability.Endpoints | Capability.Transfer
    >;
    readonly httpError: Types.Equals<Layer.Error<typeof fromHttp>, ConfigLayerFailure>;
    readonly httpNeeds: Types.Equals<Layer.Services<typeof fromHttp>, never>;
    readonly text: Types.Equals<
        Layer.Success<typeof fromText>,
        Surreal | Capability.Endpoints | Capability.Transfer
    >;
    readonly textError: Types.Equals<Layer.Error<typeof fromText>, ConfigLayerFailure>;
    readonly textNeeds: Types.Equals<Layer.Services<typeof fromText>, never>;
    readonly one: Types.Equals<
        | Layer.Success<typeof fromOne>
        | Layer.Error<typeof fromOne>
        | Layer.Services<typeof fromOne>,
        Surreal | Capability.Endpoints | Capability.Transfer | ConfigLayerFailure
    >;
    readonly failure: Types.Equals<ConfigLayerFailure, StartupFailure | Config.ConfigError>;
} = {
    webSocket: true,
    webSocketError: true,
    webSocketNeeds: true,
    http: true,
    httpError: true,
    httpNeeds: true,
    text: true,
    textError: true,
    textNeeds: true,
    one: true,
    failure: true,
};

/** An address read through a schema of the `wss` scheme is a WebSocket's: rows stream over it. */
export const rowsOverConfiguredWebSocket: Effect.Effect<unknown, unknown> = Effect.provide(
    rows,
    Surreal.layerConfig({
        url: Config.schema(Schema.TemplateLiteral(["wss://", Schema.String]), "SURREAL_URL"),
    }),
);

/** Each transport's own options, under its name. */
export const configuredTransports = Surreal.layerConfig(
    { url: Config.String("SURREAL_URL") },
    {
        requestTimeout: "5 seconds",
        webSocket: { reconnect: Schedule.spaced("1 second"), transport: { checkVersion: false } },
        http: { transport: { checkVersion: false } },
    },
);

// @ts-expect-error an address read as text may be HTTP's: nothing provides `Capability.Streaming`
export const rowsOverText: Effect.Effect<unknown, unknown> = Effect.provide(rows, fromText);

export const plainNamespace = Surreal.layerConfig({
    url: Config.String("SURREAL_URL"),
    // @ts-expect-error a namespace is a `Namespace`, not text: read it with `Config.map(Namespace)`
    namespace: Config.String("SURREAL_NAMESPACE"),
});

export const plainPassword = Surreal.layerConfig({
    url: Config.String("SURREAL_URL"),
    // @ts-expect-error a password is read `Redacted`, with `Config.Redacted`, so that it never prints
    user: Config.all({
        username: Config.String("SURREAL_USER"),
        password: Config.String("SURREAL_PASS"),
    }),
});

// @ts-expect-error each field is read from a `Config`, not given as a value
export const plainAddress = Surreal.layerConfig({ url: "ws://localhost:8000/rpc" });

// TypeScript 5.9 reports a call that matches no overload at the call, 7.1 at the option: each
// call is one line, so that its mark is over the error under both.
const address = { url: Config.String("SURREAL_URL") };
const wait = Schedule.spaced("1 second");

// @ts-expect-error a reconnect schedule is the WebSocket's alone: give it under `webSocket`
export const sharedReconnect = Surreal.layerConfig(address, { reconnect: wait });

// @ts-expect-error HTTP takes no reconnect schedule: there is no connection to lose
export const httpReconnect = Surreal.layerConfig(address, { http: { reconnect: wait } });

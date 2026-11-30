/**
 * The client's layers (decisions 23, 30 and 34) and what the entry does not show (decision 35).
 * Nothing here runs.
 *
 * Each layer's three channels are asserted with equality: what it provides, what starting it can
 * fail with, and what it needs. A program over HTTP that needs a capability does not compile
 * where it is run, and the client's internals, the route, the state kept of a session and the
 * implementations of its calls, are not exported, so a caller cannot reach state it could write.
 */
import { Effect, Layer, Stream, type Types } from "effect";
import {
    type Capability,
    type StartupFailure,
    Surreal,
    type SurrealConfig,
    type SurrealTransport,
} from "surrealdb";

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
export type NoSessionState = import("surrealdb").SessionState;
// @ts-expect-error nor the route a call is sent on
export type NoRoute = import("surrealdb").Route;
// @ts-expect-error nor the implementation of the calls, which takes a route
export type NoQueryable = typeof import("surrealdb").queryable;
// @ts-expect-error nor the implementation of `execute`
export type NoExecuteOn = typeof import("surrealdb").executeOn;

/** Merging a transport's layer keeps its capabilities; the client over it adds none. */
declare const transport: Layer.Layer<SurrealTransport | Capability.All>;
const merged = Layer.provideMerge(any, transport);
export const mergedKeeps: Types.Equals<
    Layer.Success<typeof merged>,
    Surreal | SurrealTransport | Capability.All
> = true;

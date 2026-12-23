/**
 * Type tests of the transport contract (decisions 15, 30 and 34). Nothing here runs.
 *
 * A transport carries calls, not bytes; each capability's value holds the connection that granted
 * it; and each layer's success, error and requirement are asserted with equality, one channel at
 * a time, so that a capability, an error or a requirement added or removed fails here.
 */

import {
    type CallFailure,
    type Capability,
    type RpcMethod,
    type ServerFailure,
    type SurrealCallTerminatedError,
    type SurrealConnectError,
    type SurrealConnectionUnavailableError,
    type SurrealHttpError,
    type SurrealLiveClosedError,
    type SurrealTimeoutError,
    SurrealTransport,
    type SurrealUnsupportedFeatureError,
    type SurrealUsageError,
    Transport,
    type TransportFailure,
} from "@surrealdb/effect";
import { Effect, type Layer, Stream, type Types } from "effect";

declare const webSocket: Transport.WebSocketTransportShape;
declare const http: Transport.HttpTransportShape;
declare const engine: Transport.EngineShape;
declare const shape: Transport.TransportShape;

const webSocketLayer = webSocket.layer("wss://db.example.com/rpc");
const httpLayer = http.layer("https://db.example.com");
const engineLayer = engine.layerLocal({ storage: "memory" });
const workerLayer = engine.layerWorker({ storage: "indxdb://app" });

// ---- An engine opens SurrealKV by its address, as both engines' own layers do; a scheme no
// ---- engine opens does not compile.
export const surrealKv = engine.layerLocal({ storage: "surrealkv://app" });
// @ts-expect-error `rocksdb://` is not a storage an engine of the contract opens
export const rocksDb = engine.layerLocal({ storage: "rocksdb://app" });

type Channels<L extends Layer.Any> = Transport.Channels<L>;

// ---- Each layer provides exactly its capabilities, fails with exactly its errors and needs
// ---- nothing. One equality per channel, so the failing channel is named.

export const exactLayers: {
    readonly webSocketProvides: Types.Equals<
        Channels<typeof webSocketLayer>[0],
        SurrealTransport | Capability.All
    >;
    readonly webSocketFails: Types.Equals<Channels<typeof webSocketLayer>[1], never>;
    readonly webSocketNeeds: Types.Equals<Channels<typeof webSocketLayer>[2], never>;
    readonly httpProvides: Types.Equals<
        Channels<typeof httpLayer>[0],
        SurrealTransport | Capability.Endpoints | Capability.Transfer
    >;
    readonly httpFails: Types.Equals<Channels<typeof httpLayer>[1], never>;
    readonly httpNeeds: Types.Equals<Channels<typeof httpLayer>[2], never>;
    readonly engineProvides: Types.Equals<
        Channels<typeof engineLayer>[0],
        | SurrealTransport
        | Capability.Live
        | Capability.Sessions
        | Capability.Transactions
        | Capability.Streaming
        | Capability.Transfer
    >;
    readonly engineFails: Types.Equals<Channels<typeof engineLayer>[1], SurrealConnectError>;
    readonly engineNeeds: Types.Equals<Channels<typeof engineLayer>[2], never>;
    readonly workerIsTheEngine: Types.Equals<
        Channels<typeof workerLayer>,
        Channels<typeof engineLayer>
    >;
} = {
    webSocketProvides: true,
    webSocketFails: true,
    webSocketNeeds: true,
    httpProvides: true,
    httpFails: true,
    httpNeeds: true,
    engineProvides: true,
    engineFails: true,
    engineNeeds: true,
    workerIsTheEngine: true,
};

// ---- A transport carries calls, not bytes (decision 15).

export const calls: {
    readonly request: Types.Equals<
        ReturnType<typeof shape.request>,
        Effect.Effect<unknown, TransportFailure | ServerFailure>
    >;
    readonly noUsageError: Types.Equals<
        Extract<
            Effect.Error<ReturnType<typeof shape.request>>,
            { readonly _tag: "SurrealUsageError" }
        >,
        never
    >;
    readonly methods: Types.Equals<Transport.Call["method"], RpcMethod>;
    readonly requestIsACallFailure: Effect.Error<
        ReturnType<typeof shape.request>
    > extends CallFailure
        ? true
        : false;
} = { request: true, noUsageError: true, methods: true, requestIsACallFailure: true };

// @ts-expect-error a transport takes a call, not a frame of bytes
export const bytes = shape.request(new Uint8Array([1, 2, 3]));

// @ts-expect-error a call names one of the methods of 2.2.2
export const unknownMethod = shape.request({ method: "drop_everything", params: [] });

// @ts-expect-error what a transport answers is not decoded: it is `unknown`
export const decodedByTransport: Effect.Effect<{ readonly name: string }, CallFailure> =
    shape.request({
        method: "query",
        params: [],
    });

// ---- The operations inside each capability (decision 30).

declare const live: Capability.LiveShape;
declare const transactions: Capability.TransactionsShape;
declare const streaming: Capability.StreamingShape;

export const operations: {
    readonly notificationsFailOnlyByClosing: Types.Equals<
        Stream.Error<ReturnType<typeof live.notifications>>,
        SurrealLiveClosedError
    >;
    readonly beginDependsOnTheVersion: Types.Equals<
        Effect.Error<ReturnType<typeof transactions.begin>>,
        TransportFailure | ServerFailure | SurrealUnsupportedFeatureError
    >;
    readonly commitDoesNot: Types.Equals<
        Effect.Error<ReturnType<typeof transactions.commit>>,
        TransportFailure | ServerFailure
    >;
    readonly streamDependsOnTheVersion: Types.Equals<
        Stream.Error<ReturnType<typeof streaming.stream>>,
        TransportFailure | ServerFailure | SurrealUnsupportedFeatureError
    >;
    readonly eachNeedsNothing: Types.Equals<
        | Stream.Services<ReturnType<typeof live.notifications>>
        | Effect.Services<ReturnType<typeof transactions.begin>>
        | Stream.Services<ReturnType<typeof streaming.stream>>,
        never
    >;
} = {
    notificationsFailOnlyByClosing: true,
    beginDependsOnTheVersion: true,
    commitDoesNot: true,
    streamDependsOnTheVersion: true,
    eachNeedsNothing: true,
};

// ---- `begin` and a streamed query take the check a plain call takes (decision 33), and only
// ---- the form that carries one can fail with its error.

declare const usage: SurrealUsageError;
const checkedBegin = transactions.begin(undefined, { recheck: () => usage });
const checkedStream = streaming.stream({
    method: "query",
    params: ["SELECT * FROM person"],
    recheck: () => usage,
});
const timedBegin = transactions.begin(undefined, { timeout: "1 second" });

export const checks: {
    readonly checkedBegin: Types.Equals<
        Effect.Error<typeof checkedBegin>,
        TransportFailure | ServerFailure | SurrealUnsupportedFeatureError | SurrealUsageError
    >;
    readonly checkedStream: Types.Equals<
        Stream.Error<typeof checkedStream>,
        TransportFailure | ServerFailure | SurrealUnsupportedFeatureError | SurrealUsageError
    >;
    readonly timedBeginIsUnchecked: Types.Equals<
        Effect.Error<typeof timedBegin>,
        TransportFailure | ServerFailure | SurrealUnsupportedFeatureError
    >;
} = { checkedBegin: true, checkedStream: true, timedBeginIsUnchecked: true };

// @ts-expect-error a `begin` that carries a check can fail with the check's error
export const beginCheckDropped: Effect.Effect<
    unknown,
    TransportFailure | ServerFailure | SurrealUnsupportedFeatureError
> = checkedBegin;

// @ts-expect-error a streamed query that carries a check can fail with the check's error
export const streamCheckDropped: Stream.Stream<
    unknown,
    TransportFailure | ServerFailure | SurrealUnsupportedFeatureError
> = checkedStream;

// @ts-expect-error a check is plain synchronous code that gives a usage error, not an effect
export const effectfulCheck = transactions.begin(undefined, { recheck: () => Effect.void });

// @ts-expect-error a live query is named by its branded id, not a plain string
export const plainLiveId = live.notifications("0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f70");

// @ts-expect-error a transaction is named by its sealed id, which only the client makes
export const plainTransaction = transactions.commit("txn", undefined);

// ---- A capability is tied to the connection that granted it (decision 30).

const connection = Transport.connection();

// @ts-expect-error a connection's identity is not made up
export const madeUp: Transport.ConnectionId = {};

// @ts-expect-error nor copied from one with a spread: the copy is not an identity
export const copied: Transport.ConnectionId = { ...connection };

// @ts-expect-error nor is it a string or a number that two transports could share
export const named: Transport.ConnectionId = "wss://db.example.com/rpc";

export const sameConnection: boolean = live.connection === shape.connection;

// @ts-expect-error a capability that says nothing of its connection is not one
export const unbound: Capability.LiveShape = {
    capability: "live",
    notifications: () => Stream.empty,
};

// @ts-expect-error the connection of a capability cannot be changed after it was granted
live.connection = connection;

// ---- The transport service.

// Not exported: the inferred type is the thing tested, and a declaration of it would have to name
// a private field. The test that reads it is exported through `transportProofs`.
const theTransport = Effect.gen(function* () {
    const transport = yield* SurrealTransport;
    return transport.connection;
});

const transportNeeds: Types.Equals<Effect.Services<typeof theTransport>, SurrealTransport> = true;
export const transportProofs: ReadonlyArray<unknown> = [transportNeeds];

// @ts-expect-error the transport is a requirement: nothing provides it by default
export const unprovided: Effect.Effect<Transport.ConnectionId> = theTransport;

// @ts-expect-error a WebSocket transport takes a WebSocket address
export const wrongScheme = webSocket.layer("https://db.example.com");

// @ts-expect-error an HTTP transport takes an HTTP address
export const wrongSchemeBack = http.layer("wss://db.example.com/rpc");

// @ts-expect-error an engine names the storage it opens
export const unknownStorage = engine.layerLocal({ storage: "s3://bucket" });

// ---- The health check (F26): on the contract, with exactly the failures it can have.

type Health = NonNullable<Transport.TransportShape["health"]>;

/**
 * It fails with the request, the server's unhealthy answer, the transport's closing, or the
 * request timeout, which it is under (N06).
 */
export const exactHealth: Types.Equals<
    Effect.Error<Health>,
    | SurrealCallTerminatedError
    | SurrealHttpError
    | SurrealConnectionUnavailableError
    | SurrealTimeoutError<true>
    | SurrealTimeoutError<false>
> = true;

/** It needs nothing and answers nothing. */
export const healthNeeds: Types.Equals<Effect.Services<Health>, never> = true;
export const healthAnswers: Types.Equals<
    Effect.Success<Health>,
    Effect.Success<Effect.Effect<void>>
> = true;

/** Over WebSocket its `fetch` is chosen under `health`, beside the socket's own options. */
export const webSocketHealth = webSocket.layer("wss://db.example.com/rpc", {
    health: { fetch: globalThis.fetch },
});

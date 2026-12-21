/**
 * Type tests of the embedded engines' layers (decisions 15, 29, 30 and 32). Nothing here runs.
 *
 * Each layer provides exactly the transport and the four capabilities an engine has, named one by
 * one, fails with exactly `SurrealConnectError` and needs nothing: asserted with equality, one
 * channel at a time, on the implementation before any signature widens it and on each published
 * layer. Each operation of an engine declares its exact error union, which is narrower than the
 * contract's: an engine has no socket to time out and no HTTP.
 */

import type {
    Capability,
    ServerFailure,
    SessionId,
    SurrealCallTerminatedError,
    SurrealConnectError,
    SurrealConnectionUnavailableError,
    SurrealEncodeError,
    SurrealLiveClosedError,
    SurrealProtocolError,
    SurrealTimeoutError,
    SurrealTransport,
    SurrealUnsupportedFeatureError,
    TransactionId,
    Transport,
} from "@surrealdb/effect";
import type { Effect, Layer, Scope, Stream, Types } from "effect";
import type {
    EngineBeginFailure,
    EngineCallFailure,
    EngineShapes,
    layer as engineLayer,
    NativeEngine,
    shapesOf,
} from "../../../../node/src-ts/embedded/engine.ts";
import type {
    NodeEngine,
    NodeStorageReleaseError,
    ownedNodeStorage,
} from "../../../../node/src-ts/index.ts";
import type { WasmEngine } from "../../../../wasm/src-ts/index.ts";

type Channels<L extends Layer.Any> = Transport.Channels<L>;

/** The capabilities of an engine, written out here, apart from the contract's own list. */
type Five =
    | Capability.Live
    | Capability.Sessions
    | Capability.Transactions
    | Capability.Streaming
    | Capability.Transfer;

declare const open: Effect.Effect<NativeEngine, SurrealConnectError, Scope.Scope>;
declare const implementation: ReturnType<typeof engineLayer>;
export const startupOwner: Types.Equals<
    Parameters<typeof ownedNodeStorage>[1],
    Scope.Scope | undefined
> = true;

declare const node: ReturnType<typeof NodeEngine.layer>;
declare const local: ReturnType<typeof WasmEngine.layerLocal>;
declare const worker: ReturnType<typeof WasmEngine.layerWorker>;
type Expected = readonly [SurrealTransport | Five, SurrealConnectError, never];

// ---- Each layer's three channels, exactly. The implementation is checked unwidened.

export const exactLayers: {
    readonly implementationProvides: Types.Equals<
        Channels<typeof implementation>[0],
        SurrealTransport | Five
    >;
    readonly implementationFails: Types.Equals<
        Channels<typeof implementation>[1],
        SurrealConnectError
    >;
    readonly implementationNeeds: Types.Equals<Channels<typeof implementation>[2], never>;
    readonly implementationIsTheContract: Types.Equals<
        Channels<typeof implementation>,
        Channels<Transport.EngineTransportLayer>
    >;
    readonly node: Types.Equals<Channels<typeof node>, Expected>;
    readonly local: Types.Equals<Channels<typeof local>, Expected>;
    readonly worker: Types.Equals<Channels<typeof worker>, Expected>;
    /**
     * No capability beyond the five, such as one the WebSocket transport gains later: not the
     * endpoints, which an engine does not have.
     */
    readonly notAll: Types.Equals<Five, Transport.EngineCapabilities>;
} = {
    implementationProvides: true,
    implementationFails: true,
    implementationNeeds: true,
    implementationIsTheContract: true,
    node: true,
    local: true,
    worker: true,
    notAll: true,
};

/** `WasmEngine` is the contract's `EngineShape`, with the engine's own options beside it. */
declare const wasm: typeof WasmEngine;
export const wasmIsTheShape: Transport.EngineShape = wasm;

// ---- The exact error union of every operation (decision 32).

declare const shapes: EngineShapes;
type Fails<T> = T extends Effect.Effect<infer _A, infer E, infer _R>
    ? E
    : T extends Stream.Stream<infer _A, infer E, infer _R>
      ? E
      : never;

export const exactErrors: {
    readonly call: Types.Equals<
        EngineCallFailure,
        | SurrealConnectionUnavailableError
        | SurrealCallTerminatedError
        | SurrealTimeoutError<true>
        | SurrealTimeoutError<false>
        | SurrealEncodeError
        | SurrealProtocolError
        | ServerFailure
    >;
    readonly request: Types.Equals<
        Fails<ReturnType<typeof shapes.transport.request>>,
        EngineCallFailure
    >;
    readonly stream: Types.Equals<
        Fails<ReturnType<typeof shapes.streaming.stream>>,
        EngineCallFailure
    >;
    readonly attach: Types.Equals<Fails<typeof shapes.sessions.attach>, EngineCallFailure>;
    readonly begin: Types.Equals<
        Fails<ReturnType<typeof shapes.transactions.begin>>,
        EngineCallFailure | SurrealUnsupportedFeatureError
    >;
    readonly beginNamed: Types.Equals<
        EngineBeginFailure,
        EngineCallFailure | SurrealUnsupportedFeatureError
    >;
    readonly commit: Types.Equals<
        Fails<ReturnType<typeof shapes.transactions.commit>>,
        EngineCallFailure
    >;
    readonly live: Types.Equals<
        Fails<ReturnType<typeof shapes.live.notifications>>,
        SurrealLiveClosedError
    >;
    /** Narrower than the contract: an engine's failure is one a transport may give. */
    readonly withinTheContract: EngineCallFailure extends Transport.RequestFailure ? true : false;
    /** A call's own `timeout` is the engine's to apply, and it says whether the call was sent. */
    readonly timesOut: Types.Equals<
        Extract<EngineCallFailure, { readonly _tag: "SurrealTimeoutError" }>,
        SurrealTimeoutError<true> | SurrealTimeoutError<false>
    >;
    /** No HTTP: an engine has none. */
    readonly noHttp: Types.Equals<
        Extract<EngineCallFailure, { readonly _tag: "SurrealHttpError" }>,
        never
    >;
    /** The engine's own rejection never leaves the module. */
    readonly noRejection: Types.Equals<
        Extract<EngineCallFailure, { readonly _tag: "NativeRejection" }>,
        never
    >;
} = {
    call: true,
    request: true,
    stream: true,
    attach: true,
    begin: true,
    beginNamed: true,
    commit: true,
    live: true,
    withinTheContract: true,
    timesOut: true,
    noHttp: true,
    noRejection: true,
};

// ---- What the shapes are made of: sealed ids, made by the engine (decision 29).

export const ids: {
    readonly attachMakesASession: Types.Equals<
        Effect.Success<typeof shapes.sessions.attach>,
        SessionId
    >;
    readonly beginMakesATransaction: Types.Equals<
        Effect.Success<ReturnType<typeof shapes.transactions.begin>>,
        TransactionId
    >;
    readonly shapesNeedAScope: Types.Equals<
        Effect.Services<ReturnType<typeof shapesOf>>,
        Scope.Scope
    >;
    readonly openIsScoped: Types.Equals<Effect.Services<typeof open>, Scope.Scope>;
} = {
    attachMakesASession: true,
    beginMakesATransaction: true,
    shapesNeedAScope: true,
    openIsScoped: true,
};

type OwnerProgram = ReturnType<typeof ownedNodeStorage>;
type Owner = Effect.Success<OwnerProgram>;
export const scopedOwner: Types.Equals<
    OwnerProgram,
    Effect.Effect<Owner, never, Scope.Scope>
> = true;
export const exactOwnedLayer: Types.Equals<Channels<Owner["layer"]>, Expected> = true;
export const exactStorageRelease: Types.Equals<
    ReturnType<Owner["awaitReleased"]>,
    Effect.Effect<void, NodeStorageReleaseError>
> = true;

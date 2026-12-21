/**
 * Type tests of `surrealdb/testing`. Nothing here runs.
 *
 * The scripted transport provides exactly what the transport it stands in for provides: every
 * capability, as WebSocket does, or none, as HTTP does, and its controls. Its script answers as a
 * server can, so a transport failure written into a script does not compile: it is a fault, and
 * the controls inject it. What the transport recorded cannot be forged, and what it owns cannot
 * be written by the test.
 */

import {
    type Capability,
    LiveQueryId,
    type StartupFailure,
    type Surreal,
    type SurrealLayers,
    SurrealTimeoutError,
    SurrealTransport,
    type Transport,
} from "@surrealdb/effect";
import {
    type CallOf,
    Fault,
    layer,
    layerCallsOnly,
    type Script,
    TestTransport,
} from "@surrealdb/effect/testing";
import { Effect, Layer, SubscriptionRef, type Types } from "effect";

type Channels<L extends Layer.Any> = Transport.Channels<L>;

const everything = layer();
const callsOnly = layerCallsOnly();

declare const surreal: SurrealLayers;
const client = Layer.provideMerge(surreal.layer(), everything);

// ---- Each layer provides exactly what its transport would, its controls, and nothing it
// ---- cannot fail with or needs.

export const exactLayers: {
    readonly everythingProvides: Types.Equals<
        Channels<typeof everything>[0],
        SurrealTransport | Capability.All | TestTransport
    >;
    readonly everythingFails: Types.Equals<Channels<typeof everything>[1], never>;
    readonly everythingNeeds: Types.Equals<Channels<typeof everything>[2], never>;
    readonly callsOnlyProvides: Types.Equals<
        Channels<typeof callsOnly>[0],
        SurrealTransport | Capability.Endpoints | Capability.Transfer | TestTransport
    >;
    readonly callsOnlyFails: Types.Equals<Channels<typeof callsOnly>[1], never>;
    readonly callsOnlyNeeds: Types.Equals<Channels<typeof callsOnly>[2], never>;
    // The client over the scripted transport keeps every capability and the controls.
    readonly client: Types.Equals<
        Channels<typeof client>,
        readonly [
            Surreal | SurrealTransport | Capability.All | TestTransport,
            StartupFailure,
            never,
        ]
    >;
} = {
    everythingProvides: true,
    everythingFails: true,
    everythingNeeds: true,
    callsOnlyProvides: true,
    callsOnlyFails: true,
    callsOnlyNeeds: true,
    client: true,
};

// ---- The scripted transport stands where a real one stands.

export const standsForWebSocket: Transport.WebSocketTransportLayer = everything;
export const standsForHttp: Transport.HttpTransportLayer = callsOnly;

// ---- A script answers as a server: with a value or one of the server's ten kinds.

export const script: Script = {
    query: (call: CallOf<"query">) => Effect.succeed(call.params.length),
    version: () => Effect.succeed("surrealdb-3.3.4"),
};

export const transportFailureInScript: Script = {
    // @ts-expect-error a timeout is not something the server answers: inject a fault instead
    query: () => Effect.fail(new SurrealTimeoutError({ sent: true })),
};

export const unknownMethod: Script = {
    // @ts-expect-error `select` is not an RPC method: a record operation is sent as `query`
    select: () => Effect.succeed(null),
};

export const handlerOfAnotherMethod: Script = {
    // @ts-expect-error the handler of `query` takes a call of `query`
    query: (call: CallOf<"ping">) => Effect.succeed(call),
};

// @ts-expect-error a refused call was never written, so it cannot have been disconnected
export const refusedAsDisconnected = Fault.refuse("disconnected");

// ---- What the transport recorded cannot be forged, and what it owns cannot be written.

export const forgedReceived = Effect.gen(function* () {
    const controls = yield* TestTransport;
    const real = (yield* controls.received)[0];
    if (real === undefined) return 0;
    // @ts-expect-error a record the transport did not make is not one: it has a private field
    return yield* controls.release([{ call: real.call, at: real.at, genuine: true }]);
});

export const copiedReceived = Effect.gen(function* () {
    const controls = yield* TestTransport;
    const real = (yield* controls.received)[0];
    if (real === undefined) return 0;
    // @ts-expect-error a copy made with a spread is not the record: it has no private field
    return yield* controls.release([{ ...real }]);
});

export const plainLiveId = Effect.gen(function* () {
    const controls = yield* TestTransport;
    yield* controls.notify(LiveQueryId("0189d8b3"), { action: "CREATE", record: 1, value: 1 });
    // @ts-expect-error the id of a live query is a brand, not a plain string
    yield* controls.notify("0189d8b3", { action: "CREATE", record: 1, value: 1 });
});

export const writableStatus = Effect.gen(function* () {
    const transport = yield* SurrealTransport;
    // @ts-expect-error the status is a value to read and a stream to watch, not a reference to set
    yield* SubscriptionRef.set(transport.status, "closed");
});

// ---- The calls-only layer stands for HTTP: a program that needs a capability is left needing it.

declare const liveProgram: Effect.Effect<void, never, Capability.Live>;

// @ts-expect-error the calls-only layer provides no capability, so `Capability.Live` is still needed
export const liveOverCallsOnly: Effect.Effect<void> = Effect.scoped(
    Effect.provide(liveProgram, callsOnly),
);
export const liveOverEverything: Effect.Effect<void> = Effect.scoped(
    Effect.provide(liveProgram, everything),
);

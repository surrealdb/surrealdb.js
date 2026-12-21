/**
 * Type tests of the capability services (decision 30). Nothing here runs.
 *
 * The operations that need a capability are the `client` lane's. These tests cover the services:
 * what needs one cannot run without it, and one cannot be granted with another's value.
 */

import { Capability, Transport } from "@surrealdb/effect";
import { Effect, Layer, Stream, type Types } from "effect";

const connection = Transport.connection();
const live: Capability.LiveShape = {
    capability: "live",
    connection,
    notifications: () => Stream.empty,
};
const sessions: Capability.SessionsShape = {
    capability: "sessions",
    connection,
    attach: Effect.die("not in a type test"),
    detach: () => Effect.void,
};
const transactions: Capability.TransactionsShape = {
    capability: "transactions",
    connection,
    begin: () => Effect.die("not in a type test"),
    commit: () => Effect.void,
    cancel: () => Effect.void,
};
const streaming: Capability.StreamingShape = {
    capability: "streaming",
    connection,
    stream: () => Stream.empty,
};
const endpoints: Capability.EndpointsShape = {
    capability: "endpoints",
    connection,
    request: () => Effect.die("not in a type test"),
    stream: () => Stream.empty,
};

const transfer: Capability.TransferShape = {
    capability: "transfer",
    connection,
    via: { kind: "endpoints", endpoints },
};

const watch = Effect.gen(function* () {
    const live = yield* Capability.Live;
    return live.capability;
});

const everything = Layer.mergeAll(
    Layer.succeed(Capability.Live, live),
    Layer.succeed(Capability.Sessions, sessions),
    Layer.succeed(Capability.Transactions, transactions),
    Layer.succeed(Capability.Streaming, streaming),
    Layer.succeed(Capability.Endpoints, endpoints),
    Layer.succeed(Capability.Transfer, transfer),
);
const nothing = Layer.empty;
const sessionsOnly = Layer.succeed(Capability.Sessions, sessions);

// ---- What is allowed.

export const granted: Effect.Effect<"live"> = watch.pipe(Effect.provide(everything));

export const exact: {
    readonly needs: Types.Equals<Effect.Services<typeof watch>, Capability.Live>;
    readonly all: Types.Equals<Layer.Success<typeof everything>, Capability.All>;
    readonly names: Types.Equals<
        Capability.Name,
        "live" | "sessions" | "transactions" | "streaming" | "endpoints" | "transfer"
    >;
    readonly everyNameHasAService: Types.Equals<keyof typeof Capability.byName, Capability.Name>;
    readonly eachGrantsItsOwn: Types.Equals<
        {
            // A service is an Effect of its shape, so `Effect.Success` reads the shape with names
            // that carry the stable tag.
            readonly [Name in Capability.Name]: Effect.Success<
                (typeof Capability.byName)[Name]
            >["capability"];
        },
        {
            readonly live: "live";
            readonly sessions: "sessions";
            readonly transactions: "transactions";
            readonly streaming: "streaming";
            readonly endpoints: "endpoints";
            readonly transfer: "transfer";
        }
    >;
} = { needs: true, all: true, names: true, everyNameHasAService: true, eachGrantsItsOwn: true };

// ---- What needs a capability cannot run without it.

// @ts-expect-error nothing provides the capability
export const ungranted: Effect.Effect<"live"> = watch;

// @ts-expect-error a transport without live queries does not provide it
export const withoutLive: Effect.Effect<"live"> = watch.pipe(Effect.provide(nothing));

// @ts-expect-error another capability does not stand in for it
export const wrongOne: Effect.Effect<"live"> = watch.pipe(Effect.provide(sessionsOnly));

// ---- A capability is not granted with another's value.

// @ts-expect-error the value of one capability does not grant another
export const mixedUp = Layer.succeed(Capability.Live, sessions);

// @ts-expect-error a capability is not granted with an empty value
export const empty = Layer.succeed(Capability.Live, {});

// @ts-expect-error nor with its name alone: it holds its operations and its connection
export const nameOnly = Layer.succeed(Capability.Live, { capability: "live" });

// @ts-expect-error a connection is not made up: only `Transport.connection()` makes one
export const madeUpConnection = Layer.succeed(Capability.Live, { ...live, connection: {} });

export const copiedConnection = Layer.succeed(Capability.Live, {
    ...live,
    // @ts-expect-error nor copied from a real one with a spread
    connection: { ...connection },
});

export const wrongValue = watch.pipe(
    // @ts-expect-error a capability provided by hand is checked against its whole shape
    Effect.provideService(Capability.Live)({ capability: "live" }),
);

export const timedSessions: Capability.SessionsShape = {
    ...sessions,
    attachWithTimeout: () => sessions.attach,
};
export const unsealedSession: Capability.SessionsShape = {
    ...sessions,
    // @ts-expect-error a deadline cannot turn an arbitrary string into a transport-issued SessionId
    attachWithTimeout: () => Effect.succeed("session"),
};

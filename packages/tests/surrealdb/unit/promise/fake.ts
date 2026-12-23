/**
 * A `Surreal` service whose operations are scripted, for the facade's tests. The facade runs the
 * core's own operations and nothing else, so what reaches each one, and what each answers, is
 * all a test needs to see.
 */

import {
    type Capability,
    type Connection,
    type RenewalFailure,
    Surreal,
    SurrealAuthResolverError,
} from "@surrealdb/effect";
import { Effect, Layer, Stream } from "effect";

/** The failed renewal the fake connection's status view shows. */
export const fakeRenewal: RenewalFailure = Object.freeze({
    session: undefined,
    cause: new SurrealAuthResolverError({ cause: "the provider is down" }),
});

/** One call that reached the core: the operation's name and the arguments it was given. */
export interface Reached {
    readonly name: string;
    readonly args: ReadonlyArray<unknown>;
}

/** What a scripted operation does with its arguments. */
type Scripted = (...args: ReadonlyArray<unknown>) => unknown;

const effectNames = [
    "execute",
    "query",
    "select",
    "create",
    "upsert",
    "update",
    "insert",
    "delete",
    "relate",
    "run",
    "use",
    "set",
    "unset",
    "signin",
    "signup",
    "authenticate",
    "transaction",
    "withTransaction",
    "live",
    "liveOf",
    "newSession",
    "gql",
    "queryAnswers",
    "gqlAnswers",
    "queryTraced",
    "auth",
    "revoke",
    "pgsql",
    "mysql",
] as const;

const streamNames = ["queryRows", "queryStream", "queryStatements"] as const;

export type OperationName = (typeof effectNames)[number] | (typeof streamNames)[number];

/** A fake connection: each operation records its call and runs its script, or echoes it. */
export const fakeConnection = (
    reached: Array<Reached>,
    script: Partial<Record<OperationName, Scripted>> = {},
    statusChanges: Stream.Stream<
        "connecting" | "connected" | "reconnecting" | "closed"
    > = Stream.make("connected"),
): Connection => {
    const operations: Record<string, unknown> = {};
    for (const name of effectNames) {
        operations[name] = (...args: ReadonlyArray<unknown>) => {
            reached.push({ name, args });
            const own = script[name];
            return own === undefined ? Effect.succeed({ name, args }) : own(...args);
        };
    }
    for (const name of streamNames) {
        operations[name] = (...args: ReadonlyArray<unknown>) => {
            reached.push({ name, args });
            const own = script[name];
            return own === undefined ? Stream.make({ name, args }) : own(...args);
        };
    }
    for (const name of ["invalidate", "reset", "startup"] as const) {
        operations[name] = Effect.sync(() => {
            reached.push({ name, args: [] });
        });
    }
    operations.fork = Effect.sync(() => {
        reached.push({ name: "fork", args: [] });
        return fakeConnection(reached, script, statusChanges);
    });
    operations.id = undefined;
    operations.namespace = Effect.succeed("ns");
    operations.database = Effect.succeed("db");
    operations.variables = Effect.succeed({ x: 1 });
    operations.accessToken = Effect.succeed(undefined);
    operations.closed = Effect.succeed(false);
    operations.supports = (feature: unknown) => feature === "refresh-tokens";
    operations.version = Effect.succeed("3.3.4");
    operations.health = Effect.void;
    operations.status = {
        current: Effect.succeed("connected"),
        changes: statusChanges,
        renewal: { current: Effect.succeed(fakeRenewal), changes: Stream.make(fakeRenewal) },
    };
    return operations as unknown as Connection; // type assertion: a scripted stand-in for the client lane's `Connection`; the type keys of `Queryable` exist only as types
};

/** The layer of a fake connection. */
export const fakeLayer = (
    reached: Array<Reached>,
    script: Partial<Record<OperationName, Scripted>> = {},
): Layer.Layer<Surreal> => Layer.succeed(Surreal, fakeConnection(reached, script));

/**
 * The same layer, typed as one that also provides every capability, as the WebSocket layer
 * does. The facade never reads a capability itself: the core's operations do.
 */
export const fakeLayerWithAll = (
    reached: Array<Reached>,
    script: Partial<Record<OperationName, Scripted>> = {},
): Layer.Layer<Surreal | Capability.All> =>
    fakeLayer(reached, script) as Layer.Layer<Surreal | Capability.All>; // type assertion: the scripted operations need no capability service; the type lets the facade's gated methods be called

/**
 * A layer whose connection forks a session of its own: what reaches the session is recorded in
 * `onSession`, and the session has only a session's members, so a program on it that reaches a
 * member only the connection has reaches the connection's, in `onClient`.
 */
export const fakeLayerForking = (
    onClient: Array<Reached>,
    onSession: Array<Reached>,
): Layer.Layer<Surreal | Capability.All> => {
    const {
        newSession: _newSession,
        status: _status,
        version: _version,
        health: _health,
        supports: _supports,
        startup: _startup,
        ...session
    } = fakeConnection(onSession);
    const connection: Connection = { ...fakeConnection(onClient), fork: Effect.succeed(session) };
    return Layer.succeed(Surreal, connection) as Layer.Layer<Surreal | Capability.All>; // type assertion: as for `fakeLayerWithAll`, the scripted operations need no capability service
};

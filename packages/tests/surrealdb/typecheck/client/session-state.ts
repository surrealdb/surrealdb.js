/**
 * What a session shows of itself, and the calls 2.2.2's `SurrealSession` had beyond sign-in
 * (`namespace`, `database`, `parameters`, `accessToken`, `session`, `isValid`, `reset`,
 * `revoke`, `pgsql`, `mysql`, `forkSession`), against the real declarations. Nothing runs.
 *
 * - The state is shown as values to read, never as something to write (decision 35).
 * - Tokens are branded and `Redacted`: text in their place does not compile (decision 29).
 * - A fork needs `Capability.Sessions`, so over HTTP it does not compile (decision 30).
 * - Every transport keeps the read-only view of a session the client reads (N03): one without it
 *   is not a transport, and the view cannot be written through.
 * - 2.2.2's `auth` and `using` events are `tokens` and `using`, values to read and to watch, and
 *   nothing to write (ruling 4, decision 35).
 */

import {
    AccessToken,
    type Capability,
    type Connection,
    type Database,
    Namespace,
    type RenewalFailure,
    type SessionId,
    type SignInFailure,
    type SqlResult,
    Surreal,
    type SurrealAuthResolverError,
    type SurrealUnsupportedFeatureError,
    type Tokens,
    type Transport,
    type Using,
} from "@surrealdb/effect";
import { Effect, Redacted, SubscriptionRef, type Types } from "effect";

declare const db: Connection;

export const readNamespace: Effect.Effect<Namespace | undefined> = db.namespace;

export const variablesAreACopy = Effect.map(db.variables, (variables) => {
    // @ts-expect-error the variables shown are read-only: setting one changes nothing
    variables.name = "x";
    return variables;
});

export const notWritable = () => {
    // @ts-expect-error the session's namespace is read, not set: use `use` to change it
    db.namespace = Effect.succeed(Namespace("other"));
};

// @ts-expect-error a token is an AccessToken and a RefreshToken, both Redacted, not text
export const plainTokens = db.revoke({ access: "a", refresh: "r" });

const access = AccessToken(Redacted.make("a"));
// @ts-expect-error a refresh token is not an access token: the brands differ
export const swapped = db.revoke({ access, refresh: access });

// @ts-expect-error an isolation level the server does not know is refused
export const isolation = db.pgsql("SELECT 1", { atomic: true, isolation: "chaos" });

export const rowsUnknown = Effect.map(db.pgsql("SELECT 1"), (result: SqlResult) => {
    const first = result.statements[0];
    if (first?.status !== "OK") return 0;
    // @ts-expect-error a row is not decoded: it is unknown until the caller checks it
    return first.rows?.[0].name;
});

declare const httpUrl: `http://${string}`;
const forkedOverHttp = Effect.provide(
    Effect.scoped(
        Effect.gen(function* () {
            return yield* (yield* Surreal).fork;
        }),
    ),
    Surreal.layerHttp(httpUrl),
);
// @ts-expect-error a fork needs Capability.Sessions, which HTTP does not provide
export const forkOverHttp: Effect.Effect<unknown, unknown, never> = forkedOverHttp;

declare const viewless: Omit<Transport.TransportShape, "session">;
// @ts-expect-error a transport implements `session`: it is the one owner of what a session is
export const noView: Transport.TransportShape = viewless;

export const viewIsRead: Types.Equals<
    Transport.TransportShape["session"],
    (session: SessionId | undefined) => Transport.Subscribable<Transport.SessionView | undefined>
> = true;

declare const shape: Transport.TransportShape;
export const viewIsReadOnly = Effect.map(shape.session(undefined).current, (view) => {
    if (view === undefined) return view;
    // @ts-expect-error the view is read-only: the transport alone changes what a session is
    view.access = undefined;
    return view;
});

export const tokensAreWatched: Types.Equals<
    Connection["tokens"],
    Transport.Subscribable<Tokens | undefined>
> = true;
export const usingIsWatched: Types.Equals<
    Connection["using"],
    Transport.Subscribable<Using>
> = true;
export const usingHolds: Types.Equals<
    Using,
    { readonly namespace: Namespace | undefined; readonly database: Database | undefined }
> = true;

// @ts-expect-error the tokens can be read and watched, not set: sign in to change them
export const forcedTokens = SubscriptionRef.set(db.tokens, undefined);
// @ts-expect-error the selection can be read and watched, not set: `use` changes it
export const forcedUsing = SubscriptionRef.set(db.using, {
    namespace: undefined,
    database: undefined,
});

// 2.2.2's `TransactionOptions.as` ran one request as another identity. A call carries none of its
// own (decision 30, ruling 1): a transaction as another identity runs on a session signed in as
// it.
export const transactionAsAnother: Effect.Effect<
    unknown,
    unknown,
    Capability.Sessions | Capability.Transactions
> = Effect.scoped(
    Effect.gen(function* () {
        const other = yield* db.fork;
        yield* other.signin({ username: "other", password: Redacted.make("secret") });
        return yield* other.withTransaction((tx) => tx.query("RETURN $auth"));
    }),
);
// @ts-expect-error a transaction has no identity of its own: sign a session in as it instead
export const transactionAs = db.transaction(["RETURN 1"], { as: { username: "other" } });

// 2.2.2's `error` event for a socket that could not be made ready is `status.failure`: the last
// failure of an attempt to connect, to read and to watch, and nothing to write (ruling 4).
export const failureIsWatched: Types.Equals<
    Connection["status"]["failure"],
    Transport.Subscribable<Transport.ReadyFailure | undefined>
> = true;
// @ts-expect-error the last failure can be read and watched, not set
export const forcedFailure = SubscriptionRef.set(db.status.failure, undefined);

// 2.2.2's `error` event for a renewal before expiry that failed is `status.renewal`: the session
// and the cause, to read and to watch, and nothing to write (ruling 4).
export const renewalIsWatched: Types.Equals<
    Connection["status"]["renewal"],
    Transport.Subscribable<RenewalFailure | undefined>
> = true;
export const renewalCause: Types.Equals<
    RenewalFailure["cause"],
    SignInFailure | SurrealAuthResolverError | SurrealUnsupportedFeatureError
> = true;
// @ts-expect-error the last failed renewal can be read and watched, not set
export const forcedRenewal = SubscriptionRef.set(db.status.renewal, undefined);

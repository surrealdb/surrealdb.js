/**
 * What the facade takes as plain JavaScript values, and how each becomes the core's.
 *
 * The core's names, tokens and secrets are brands and `Redacted` values, and its reconnect policy
 * is an Effect `Schedule`. A caller of the facade gives a string or a `Secret` for each token and
 * secret, a string for each name, and an object of numbers for the reconnect policy, so it never
 * imports `effect`. An expression is written by `expr`, which gives its query. It may still give
 * the core's own values, which pass through unchanged.
 *
 * A brand is a type only, so a name needs no conversion at run time: a string is the value. A
 * secret, a token and the reconnect policy are converted here, at the edge of the facade, before
 * the core sees them, and nowhere else.
 */

import {
    type AccessName,
    type Auth,
    type Bindings,
    type BoundQuery,
    AccessToken as CoreAccessToken,
    RefreshToken as CoreRefreshToken,
    type Credentials,
    expr as coreExpr,
    type Database,
    type ExprLike,
    type LiveQueryId,
    type Namespace,
    type ProvidedAuth,
    type RefreshableTokens,
    type SurrealConfig,
    type Tokens,
    type TransactionOptions,
    type Transport,
} from "@surrealdb/effect";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import { type AccessToken, type RefreshToken, redactedOf, Secret } from "./secret.ts";

// ---------------------------------------------------------------------------------------------
// Names, secrets and tokens
// ---------------------------------------------------------------------------------------------

/** A name the facade takes: a string, or the core's brand of it. */
export type NameInput<Brand> = Brand | string;

/** A secret the facade takes: a string, a `Secret`, or the core's `Redacted`. It never prints once taken. */
export type SecretInput = string | Secret | Redacted.Redacted<string>;

/** An access token the facade takes: a string, the facade's `AccessToken`, or the core's. */
export type AccessTokenInput = string | AccessToken | CoreAccessToken;

/** A refresh token the facade takes: a string, the facade's `RefreshToken`, or the core's. */
export type RefreshTokenInput = string | RefreshToken | CoreRefreshToken;

/** The namespace and database the facade takes, each a string or the core's brand. */
export interface UsingInput {
    readonly namespace?: NameInput<Namespace> | undefined;
    readonly database?: NameInput<Database> | undefined;
}

/** A live query's id the facade takes: a string, or the core's `LiveQueryId`. */
export type LiveQueryIdInput = NameInput<LiveQueryId>;

/**
 * Credentials as the facade takes them: the core's `Credentials`, with a string for each name and
 * for the password or the key.
 */
export type CredentialsInput =
    | {
          readonly username: string;
          readonly password: SecretInput;
          /** A system user signing in through an access method. */
          readonly access?: NameInput<AccessName> | undefined;
          readonly namespace?: NameInput<Namespace> | undefined;
          readonly database?: NameInput<Database> | undefined;
      }
    | {
          readonly access: NameInput<AccessName>;
          readonly namespace: NameInput<Namespace>;
          readonly database: NameInput<Database>;
          readonly variables: Bindings;
      }
    /** A bearer access method's key. */
    | {
          readonly access: NameInput<AccessName>;
          readonly key: SecretInput;
          readonly namespace?: NameInput<Namespace> | undefined;
          readonly database?: NameInput<Database> | undefined;
      };

/** What a credentials provider gives: credentials, an access token, or `undefined` for none. */
export type ProvidedAuthInput = CredentialsInput | AccessTokenInput | undefined;

/** Tokens as the facade takes them: each a string, or the core's token. */
export interface TokensInput {
    readonly access: AccessTokenInput;
    readonly refresh?: RefreshTokenInput | undefined;
}

/** Tokens that can be exchanged for new ones, as the facade takes them. */
export interface RefreshableTokensInput {
    readonly access: AccessTokenInput;
    readonly refresh: RefreshTokenInput;
}

const secretOf = (secret: SecretInput): Redacted.Redacted<string> => {
    if (typeof secret === "string") return Redacted.make(secret);
    return secret instanceof Secret ? redactedOf(secret) : secret;
};

/** True when a value is a token the facade takes: a string, a `Secret` or the core's `Redacted`. */
export const isToken = (value: unknown): value is AccessTokenInput =>
    typeof value === "string" || value instanceof Secret || Redacted.isRedacted(value);

/** The core's `AccessToken` for a token the facade took. */
export const accessTokenOf = (token: AccessTokenInput): CoreAccessToken => {
    if (typeof token === "string") return CoreAccessToken(Redacted.make(token));
    return token instanceof Secret ? CoreAccessToken(redactedOf(token)) : token;
};

const refreshTokenOf = (token: RefreshTokenInput): CoreRefreshToken => {
    if (typeof token === "string") return CoreRefreshToken(Redacted.make(token));
    return token instanceof Secret ? CoreRefreshToken(redactedOf(token)) : token;
};

/**
 * The core's `Credentials` for those the facade took: a new object, with each field read by its
 * name, so a field that is a getter of a class is read too. Only a password and a key are
 * converted; each name is already its brand's value. The caller's object is not changed.
 */
export const credentialsOf = (credentials: CredentialsInput): Credentials => {
    if ("password" in credentials) {
        const { username, password, access, namespace, database } = credentials;
        // type assertion: a name the facade takes as a string is the brand's value at run time
        return {
            username,
            password: secretOf(password),
            access,
            namespace,
            database,
        } as Credentials;
    }
    if ("key" in credentials) {
        const { access, key, namespace, database } = credentials;
        // type assertion: as above
        return { access, key: secretOf(key), namespace, database } as Credentials;
    }
    const { access, namespace, database, variables } = credentials;
    // type assertion: as above
    return { access, namespace, database, variables } as Credentials;
};

/** The core's `Tokens` for those the facade took. */
export const tokensOf = (tokens: TokensInput): Tokens => ({
    access: accessTokenOf(tokens.access),
    refresh: tokens.refresh === undefined ? undefined : refreshTokenOf(tokens.refresh),
});

/** The core's `RefreshableTokens` for those the facade took. */
export const refreshableTokensOf = (tokens: RefreshableTokensInput): RefreshableTokens => ({
    access: accessTokenOf(tokens.access),
    refresh: refreshTokenOf(tokens.refresh),
});

/** What a credentials provider gave, as the core takes it. */
export const providedAuthOf = (provided: ProvidedAuthInput): ProvidedAuth => {
    if (provided === undefined) return undefined;
    // A `Redacted` given here is an access token, as the type says.
    if (isToken(provided)) return accessTokenOf(provided);
    return credentialsOf(provided);
};

/** True when a value is the core's `Auth`, which the facade passes on as it is. */
export const isCoreAuth = (auth: object): auth is Auth =>
    "_tag" in auth && (auth._tag === "Token" || auth._tag === "Provider");

// ---------------------------------------------------------------------------------------------
// Waits: reconnecting, and repeating a transaction
// ---------------------------------------------------------------------------------------------

/** The fields of 2.2.2's `ReconnectOptions` and `RetryOptions` that make the waits. */
interface Backoff {
    readonly attempts: number;
    readonly retryDelay: number;
    readonly retryDelayMax: number;
    readonly retryDelayMultiplier: number;
    readonly retryDelayJitter: number;
}

/**
 * The waits of 2.2.2's `ReconnectContext` and `RetryContext`, as a schedule: the wait before
 * attempt n, counted from 1, is `retryDelay` × `retryDelayMultiplier`ⁿ, moved by up to
 * `retryDelayJitter` of it either way, then capped at `retryDelayMax`. It allows `attempts`
 * attempts after the first, or no limit for `-1`; `undefined` when it allows none, as 2.2.2 made
 * none for any other `attempts` of zero or less.
 */
const backoff = (options: Backoff): Schedule.Schedule<Duration.Duration> | undefined => {
    const { attempts, retryDelay, retryDelayMax, retryDelayMultiplier, retryDelayJitter } = options;
    if (attempts !== -1 && attempts <= 0) return undefined;
    const waits = Schedule.exponential(
        Duration.millis(retryDelay * retryDelayMultiplier),
        retryDelayMultiplier,
    ).pipe(
        Schedule.modifyDelay(({ duration }) =>
            Effect.map(Random.nextBetween(1 - retryDelayJitter, 1 + retryDelayJitter), (factor) =>
                Duration.millis(Math.min(Duration.toMillis(duration) * factor, retryDelayMax)),
            ),
        ),
    );
    return attempts === -1 ? waits : Schedule.upTo(waits, { times: attempts });
};

/**
 * How the WebSocket reconnects, as 2.2.2's `ReconnectOptions`. Each field left out keeps 2.2.2's
 * default: the wait before attempt n, counted from 1, is `retryDelay` × `retryDelayMultiplier`ⁿ,
 * moved by up to `retryDelayJitter` either way and capped at `retryDelayMax`, without a limit on
 * the attempts.
 */
export interface ReconnectOptions {
    /** Reconnect after a connection dropped. `true` by default. */
    readonly enabled?: boolean | undefined;
    /**
     * How many attempts to make after the first: `-1` (the default) for no limit, and none for any
     * other number of zero or less.
     */
    readonly attempts?: number | undefined;
    /** The base wait, in milliseconds. 1,000 by default. */
    readonly retryDelay?: number | undefined;
    /** The longest wait, in milliseconds, jitter included. 20,000 by default. */
    readonly retryDelayMax?: number | undefined;
    /** What each wait is multiplied by. 2 by default. */
    readonly retryDelayMultiplier?: number | undefined;
    /** How far each wait is moved at random, as a fraction of it. 0.1 by default. */
    readonly retryDelayJitter?: number | undefined;
    /**
     * Called with the failure of each attempt that failed. Reconnecting stops when it answers
     * `false`.
     */
    readonly catch?: ((failure: Transport.ReadyFailure) => boolean) | undefined;
    /**
     * Write a call again after reconnecting when the connection dropped after the call was written
     * and before its answer. `false` by default: such a call fails with
     * `SurrealCallTerminatedError`. With `true` the server may carry a call out twice. A call of a
     * transaction, a live query's registration, a streamed query and a call that authenticates
     * still fail. The WebSocket transport's `resendPending`.
     */
    readonly resendPending?: boolean | undefined;
}

type ReconnectSchedule = NonNullable<SurrealConfig["reconnect"]>;

/**
 * How the WebSocket reconnects, as the facade takes it: `true` for the default, `false` for never,
 * the options of 2.2.2, or the core's schedule.
 */
export type ReconnectInput = boolean | ReconnectOptions | ReconnectSchedule;

/**
 * The core's reconnect schedule for what the facade took, or `undefined` for the core's default,
 * which is 2.2.2's and the same as `reconnectOf({})`.
 */
export const reconnectOf = (reconnect: ReconnectInput): ReconnectSchedule | undefined => {
    if (reconnect === true) return undefined;
    if (reconnect === false) return Schedule.recurs(0);
    if (Schedule.isSchedule(reconnect)) return reconnect;
    const options: ReconnectOptions = reconnect;
    if (options.enabled === false) return Schedule.recurs(0);
    const waits = backoff({
        attempts: options.attempts ?? -1,
        retryDelay: options.retryDelay ?? 1_000,
        retryDelayMax: options.retryDelayMax ?? 20_000,
        retryDelayMultiplier: options.retryDelayMultiplier ?? 2,
        retryDelayJitter: options.retryDelayJitter ?? 0.1,
    });
    if (waits === undefined) return Schedule.recurs(0);
    const keep = options.catch;
    if (keep === undefined) return waits;
    return Schedule.while(
        waits,
        ({ input }: Schedule.Metadata<Duration.Duration, Transport.ReadyFailure | undefined>) =>
            input === undefined || keep(input),
    );
};

/** The WebSocket transport's `resendPending` that reconnect options ask for, if they ask. */
export const resendPendingOf = (reconnect: ReconnectInput | undefined): boolean | undefined =>
    typeof reconnect === "object" && !Schedule.isSchedule(reconnect)
        ? reconnect.resendPending
        : undefined;

/**
 * How a transaction is repeated after a conflict, as 2.2.2's `RetryOptions`. Each field left out
 * keeps 2.2.2's default: at most five attempts after the first, the wait before attempt n, counted
 * from 1, `retryDelay` × `retryDelayMultiplier`ⁿ, moved by up to `retryDelayJitter` either way and
 * capped at `retryDelayMax`. Only a conflict is repeated, as the core repeats it (decision 37).
 */
export interface RetryOptions {
    /** Repeat a transaction after a conflict. `true` by default, when options are given. */
    readonly enabled?: boolean | undefined;
    /**
     * How many attempts to make after the first: 5 by default, `-1` for no limit, and none for any
     * other number of zero or less.
     */
    readonly attempts?: number | undefined;
    /** The base wait, in milliseconds. 100 by default. */
    readonly retryDelay?: number | undefined;
    /** The longest wait, in milliseconds, jitter included. 2,000 by default. */
    readonly retryDelayMax?: number | undefined;
    /** What each wait is multiplied by. 2 by default. */
    readonly retryDelayMultiplier?: number | undefined;
    /** How far each wait is moved at random, as a fraction of it. 0.1 by default. */
    readonly retryDelayJitter?: number | undefined;
}

type ConflictSchedule = NonNullable<TransactionOptions["retryConflicts"]>;

/**
 * How a transaction is repeated after a conflict, as the facade takes it: `true` for 2.2.2's
 * policy, `false` for never, the options of 2.2.2, or the core's schedule.
 */
export type RetryInput = boolean | RetryOptions | ConflictSchedule;

/** The core's schedule of conflicts for what the facade took, or `undefined` for none. */
export const retryConflictsOf = (retry: RetryInput | undefined): ConflictSchedule | undefined => {
    if (retry === undefined || retry === false) return undefined;
    if (Schedule.isSchedule(retry)) return retry;
    const options: RetryOptions = retry === true ? {} : retry;
    if (options.enabled === false) return undefined;
    return backoff({
        attempts: options.attempts ?? 5,
        retryDelay: options.retryDelay ?? 100,
        retryDelayMax: options.retryDelayMax ?? 2_000,
        retryDelayMultiplier: options.retryDelayMultiplier ?? 2,
        retryDelayJitter: options.retryDelayJitter ?? 0.1,
    });
};

/** A transaction's options, as the facade takes them. */
export interface PromiseTransactionOptions {
    /**
     * Repeat the transaction after a conflict: `true` for 2.2.2's policy, `false` (the default)
     * for never, 2.2.2's `RetryOptions`, or an Effect `Schedule` of conflicts.
     */
    readonly retryConflicts?: RetryInput | undefined;
}

// ---------------------------------------------------------------------------------------------
// Expressions
// ---------------------------------------------------------------------------------------------

/**
 * Makes a `BoundQuery` of an expression, as the core's `expr` does, and gives it at once, as
 * 2.2.2's `expr` did: `surql` splices it into a query whole, and the option `where` takes it. An
 * expression that cannot be written throws `SurrealExpressionError`, before anything is sent. The
 * option `where` also takes the expression itself, and writes it when the call is made. The
 * `surrealdb` package exports it as `expr`.
 *
 * ```ts
 * const where = expr(and(eq("age", 36), gt("score", 10)));
 * await db.query(surql`SELECT * FROM person WHERE ${where}`);
 * ```
 */
export const exprOf = (expression: ExprLike): BoundQuery => Effect.runSync(coreExpr(expression));

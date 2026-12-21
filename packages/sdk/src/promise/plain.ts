/**
 * What the facade takes as plain JavaScript values, and how each becomes the core's.
 *
 * The core's names, tokens and secrets are brands and `Redacted` values, and its reconnect policy
 * is an Effect `Schedule`. A caller of the facade gives a string for each name, token and secret,
 * and an object of numbers for the reconnect policy, so it never imports `effect`. An expression
 * is written by `expr`, which resolves with its query. It may still give the core's own values,
 * which pass through unchanged.
 *
 * A brand is a type only, so a name needs no conversion at run time: a string is the value. A
 * secret, a token and the reconnect policy are converted here, at the edge of the facade, before
 * the core sees them, and nowhere else.
 */

import {
    type AccessName,
    AccessToken,
    type Auth,
    type Bindings,
    type BoundQuery,
    type Credentials,
    expr as coreExpr,
    type Database,
    type ExprLike,
    type LiveQueryId,
    type Namespace,
    type ProvidedAuth,
    type RefreshableTokens,
    RefreshToken,
    type SurrealConfig,
    type SurrealExpressionError,
    type Tokens,
    type Transport,
} from "@surrealdb/effect";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import { rejected, type SurrealPromise } from "./run.ts";

// ---------------------------------------------------------------------------------------------
// Names, secrets and tokens
// ---------------------------------------------------------------------------------------------

/** A name the facade takes: a string, or the core's brand of it. */
export type NameInput<Brand> = Brand | string;

/** A secret the facade takes: a string, or a `Redacted` one. It never prints once taken. */
export type SecretInput = string | Redacted.Redacted<string>;

/** An access token the facade takes: a string, or the core's `AccessToken`. */
export type AccessTokenInput = string | AccessToken;

/** A refresh token the facade takes: a string, or the core's `RefreshToken`. */
export type RefreshTokenInput = string | RefreshToken;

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

/** The text of a secret, a token or a key the client gave back. Use it only where it must leave. */
export const reveal = (secret: Redacted.Redacted<string>): string => Redacted.value(secret);

const secretOf = (secret: SecretInput): Redacted.Redacted<string> =>
    typeof secret === "string" ? Redacted.make(secret) : secret;

/** The core's `AccessToken` for a token the facade took. */
export const accessTokenOf = (token: AccessTokenInput): AccessToken =>
    typeof token === "string" ? AccessToken(Redacted.make(token)) : token;

const refreshTokenOf = (token: RefreshTokenInput): RefreshToken =>
    typeof token === "string" ? RefreshToken(Redacted.make(token)) : token;

/**
 * The core's `Credentials` for those the facade took. Only a password and a key are converted;
 * each name is already its brand's value. The caller's object is not changed.
 */
export const credentialsOf = (credentials: CredentialsInput): Credentials => {
    if ("password" in credentials) {
        return { ...credentials, password: secretOf(credentials.password) } as Credentials; // type assertion: a name the facade takes as a string is the brand's value at run time
    }
    if ("key" in credentials) {
        return { ...credentials, key: secretOf(credentials.key) } as Credentials; // type assertion: as above
    }
    return credentials as Credentials; // type assertion: as above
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
    if (typeof provided === "string" || Redacted.isRedacted(provided)) {
        return accessTokenOf(provided as AccessTokenInput); // type assertion: a `Redacted` given here is an access token
    }
    return credentialsOf(provided);
};

/** True when a value is the core's `Auth`, which the facade passes on as it is. */
export const isCoreAuth = (auth: object): auth is Auth =>
    "_tag" in auth && (auth._tag === "Token" || auth._tag === "Provider");

// ---------------------------------------------------------------------------------------------
// Reconnecting
// ---------------------------------------------------------------------------------------------

/**
 * How the WebSocket reconnects, as 2.2.2's `ReconnectOptions`. Each field left out keeps 2.2.2's
 * default: the wait before attempt n, counted from 1, is `retryDelay` × `retryDelayMultiplier`ⁿ,
 * moved by up to `retryDelayJitter` either way and capped at `retryDelayMax`, without a limit on
 * the attempts.
 */
export interface ReconnectOptions {
    /** Reconnect after a connection dropped. `true` by default. */
    readonly enabled?: boolean | undefined;
    /** How many attempts to make, `-1` (the default) for no limit. */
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
}

type ReconnectSchedule = NonNullable<SurrealConfig["reconnect"]>;

/**
 * How the WebSocket reconnects, as the facade takes it: `true` for the default, `false` for never,
 * the options of 2.2.2, or the core's schedule.
 */
export type ReconnectInput = boolean | ReconnectOptions | ReconnectSchedule;

/**
 * The core's reconnect schedule for what the facade took, or `undefined` for the core's default,
 * which is 2.2.2's.
 */
export const reconnectOf = (reconnect: ReconnectInput): ReconnectSchedule | undefined => {
    if (reconnect === true) return undefined;
    if (reconnect === false) return Schedule.recurs(0);
    if (Schedule.isSchedule(reconnect)) return reconnect;
    const options: ReconnectOptions = reconnect;
    const attempts = options.attempts ?? -1;
    if (options.enabled === false || attempts === 0) return Schedule.recurs(0);
    const retryDelay = options.retryDelay ?? 1_000;
    const multiplier = options.retryDelayMultiplier ?? 2;
    const longest = options.retryDelayMax ?? 20_000;
    const jitter = options.retryDelayJitter ?? 0.1;
    const waits = Schedule.exponential(Duration.millis(retryDelay * multiplier), multiplier).pipe(
        Schedule.modifyDelay(({ duration }) =>
            Effect.map(Random.nextBetween(1 - jitter, 1 + jitter), (factor) =>
                Duration.millis(Math.min(Duration.toMillis(duration) * factor, longest)),
            ),
        ),
    );
    const limited = attempts > 0 ? Schedule.upTo(waits, { times: attempts }) : waits;
    const keep = options.catch;
    if (keep === undefined) return limited;
    return Schedule.while(
        limited,
        ({ input }: Schedule.Metadata<Duration.Duration, Transport.ReadyFailure | undefined>) =>
            input === undefined || keep(input),
    );
};

// ---------------------------------------------------------------------------------------------
// Expressions
// ---------------------------------------------------------------------------------------------

/**
 * Makes a `BoundQuery` of an expression, as the core's `expr` does, and resolves with it: `surql`
 * splices it into a query whole. An expression that cannot be written rejects with
 * `SurrealExpressionError` before anything is sent. The `surrealdb` package exports it as `expr`.
 *
 * ```ts
 * const where = await expr(and(eq("age", 36), gt("score", 10)));
 * await db.query(surql`SELECT * FROM person WHERE ${where}`);
 * ```
 */
export const exprPromise = (
    expression: ExprLike,
): SurrealPromise<BoundQuery, SurrealExpressionError> => {
    const written = Effect.runSync(
        Effect.match(coreExpr(expression), {
            onFailure: (error) => ({ failed: true as const, error }),
            onSuccess: (bound) => ({ failed: false as const, bound }),
        }),
    );
    return written.failed ? rejected(written.error) : Promise.resolve(written.bound);
};

/**
 * Sessions: the calls of one session, its sign-in, and what is kept of it to restore it on a new
 * socket (decision 24).
 *
 * A session's state, its namespace and database, its variables and how it is authenticated, is
 * kept by the client, never shown to the caller (decision 35), and replayed by `restore` on every
 * socket before the calls that waited are released. A token is kept as `Redacted` and exposed
 * only into the one call that sends it, so it does not print. A record sign-in's variables are
 * sent and not kept.
 *
 * After a reconnect a session is authenticated by the token it holds, else by the application's
 * credentials provider, else it stays unauthenticated. A sign-in whose outcome is unknown is never
 * repeated. Refresh tokens are kept and returned, and not yet spent on a restore.
 */
import type { RecordId, Table } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import {
    type AccessName,
    AccessToken,
    Database,
    type LiveQueryId,
    Namespace,
    RefreshToken,
    type SessionId,
} from "./Brand.ts";
import type * as Capability from "./Capability.ts";
import {
    type CallFailure,
    deliveryOf,
    type SessionFailure,
    type SignInFailure,
    SurrealAuthenticationError,
    type SurrealAuthResolverError,
    type SurrealDecodeError,
    SurrealEncodeError,
    type SurrealError,
    SurrealNotAllowedError,
    SurrealNotFoundError,
    SurrealProtocolError,
    type SurrealUnsupportedFeatureError,
} from "./errors.ts";
import type { LiveFields, LiveHandle, LiveOptions, LiveQueryFields } from "./Live.ts";
import {
    type AnyDecoder,
    type Bindings,
    type BoundQuery,
    type Decoded,
    type DecoderServices,
    type NoIndexSignature,
    type OnlyKeysOf,
    type Queryable,
    queryable,
    type WithDecoder,
    type WithoutDecoder,
} from "./Query.ts";
import { type Route, requireFeature, send } from "./Route.ts";
import {
    readSqlResult,
    type SqlDialect,
    type SqlOptions,
    type SqlResult,
    type SqlStatements,
    sqlParams,
} from "./Sql.ts";
import type { TransactionOptions, WithTransaction } from "./Transaction.ts";
import { operation } from "./telemetry.ts";

export type Credentials =
    | {
          readonly username: string;
          readonly password: Redacted.Redacted<string>;
          readonly namespace?: Namespace;
          readonly database?: Database;
      }
    | {
          readonly access: AccessName;
          readonly namespace: Namespace;
          readonly database: Database;
          readonly variables: Bindings;
      };

export interface Tokens {
    readonly access: AccessToken;
    readonly refresh: RefreshToken | undefined;
}

export type Auth =
    | { readonly _tag: "Token"; readonly token: AccessToken }
    /**
     * Asked for the session's first sign-in, and again after a reconnect when the session's token
     * is no longer valid. Nothing renews a token before it expires. It must be safe to repeat.
     */
    | {
          readonly _tag: "Provider";
          readonly credentials: Effect.Effect<Credentials, SurrealAuthResolverError>;
      };

/** The two ways to authenticate a session. */
export const Auth: {
    readonly token: (token: AccessToken) => Auth;
    readonly provider: (credentials: Effect.Effect<Credentials, SurrealAuthResolverError>) => Auth;
} = Object.freeze({
    token: (token: AccessToken): Auth => Object.freeze({ _tag: "Token", token }),
    provider: (credentials: Effect.Effect<Credentials, SurrealAuthResolverError>): Auth =>
        Object.freeze({ _tag: "Provider", credentials }),
});

export interface SessionOptions {
    readonly namespace?: Namespace;
    readonly database?: Database;
    readonly auth?: Auth;
    readonly variables?: Bindings;
}

/** The same check as `OnlyKeysOf`, one level down, for the `buffer` of a live query's options. */
export type BufferKeysOf<O> = O extends { readonly buffer: infer B }
    ? OnlyKeysOf<B, NonNullable<LiveFields["buffer"]>>
    : unknown;

/**
 * The options of `liveOf`: the buffer alone. A query that exists already keeps what it was
 * registered with and is never restarted, so `select`, `where`, `fetch` and `restart` are not
 * options of `liveOf`.
 */
export type LiveOfFields = Omit<LiveFields, "restart" | keyof LiveQueryFields>;
export type LiveOfOptions = LiveOfFields & WithoutDecoder;

/** A batch of queries sent as one request inside `BEGIN` and `COMMIT` (decisions 12 and 37). */
export type BatchOptions = TransactionOptions;

export interface Session extends Queryable {
    /** The session on the server: `undefined` for the connection's own session. */
    readonly id: SessionId | undefined;
    /** The namespace the session has selected, as the server answered it. */
    readonly namespace: Effect.Effect<Namespace | undefined>;
    /** The database the session has selected, as the server answered it. */
    readonly database: Effect.Effect<Database | undefined>;
    /** The variables the session has set, as a copy: changing it changes nothing. */
    readonly variables: Effect.Effect<Readonly<Record<string, unknown>>>;
    /** The access token the session is authenticated with, if any. It does not print. */
    readonly accessToken: Effect.Effect<AccessToken | undefined>;
    /** True once the session was detached: its calls are refused from then on. */
    readonly closed: Effect.Effect<boolean>;
    readonly use: (target: {
        readonly namespace?: Namespace;
        readonly database?: Database;
    }) => Effect.Effect<void, CallFailure>;
    readonly set: (name: string, value: unknown) => Effect.Effect<void, CallFailure>;
    readonly unset: (name: string) => Effect.Effect<void, CallFailure>;
    readonly signin: (credentials: Credentials) => Effect.Effect<Tokens, SignInFailure>;
    readonly signup: (credentials: Credentials) => Effect.Effect<Tokens, SignInFailure>;
    readonly authenticate: (token: AccessToken) => Effect.Effect<void, SignInFailure>;
    readonly invalidate: Effect.Effect<void, CallFailure>;
    /**
     * Clears the session on the server: its namespace and database, its variables and its
     * authentication.
     */
    readonly reset: Effect.Effect<void, CallFailure>;
    /**
     * Revokes a refresh token, the session's own when no tokens are given, so that no session
     * renews its authentication with it. The access token stays. A session with no refresh token
     * has nothing to revoke, and nothing is sent. SurrealDB 3.0 or later.
     */
    readonly revoke: (
        tokens?: Tokens,
    ) => Effect.Effect<void, CallFailure | SurrealUnsupportedFeatureError>;
    /**
     * Runs PostgreSQL text on this session. A positional parameter (`$1`, `$2`) binds to the
     * variable `_1`, `_2`. A statement that fails is an `ERR` entry of the answer, and the call
     * still succeeds. SurrealDB 4.0 or later, on a server that does not deny the method.
     */
    readonly pgsql: (
        statements: SqlStatements,
        options?: SqlOptions,
    ) => Effect.Effect<SqlResult, CallFailure | SurrealUnsupportedFeatureError>;
    /** Runs MySQL text on this session: the n-th `?` binds to `_n`. See `pgsql`. */
    readonly mysql: Session["pgsql"];
    /**
     * A new session on the same connection with this one's namespace, database, variables and
     * authentication, as they are now. Leaving the scope detaches it.
     */
    readonly fork: Effect.Effect<Session, SessionFailure, Scope.Scope | Capability.Sessions>;

    /** Several queries as one request, wrapped in BEGIN and COMMIT. Works over HTTP. */
    readonly transaction: (
        queries: ReadonlyArray<string | BoundQuery>,
        options?: BatchOptions,
    ) => Effect.Effect<ReadonlyArray<unknown>, CallFailure>;

    /** An interactive transaction. Commits when `body` succeeds. Cancels otherwise. */
    readonly withTransaction: WithTransaction;

    /** Registers a live query, then returns its events. Leaving the scope sends KILL. */
    readonly live: {
        <D extends AnyDecoder>(
            what: Table | RecordId,
            options: LiveFields & WithDecoder<D>,
        ): Effect.Effect<
            LiveHandle<Decoded<D>, SurrealDecodeError, DecoderServices<D>>,
            CallFailure,
            Scope.Scope | Capability.Live
        >;
        <const O extends LiveOptions = LiveOptions>(
            what: Table | RecordId,
            options?: LiveOptions &
                WithoutDecoder &
                O &
                NoIndexSignature<O> &
                OnlyKeysOf<O, LiveOptions> &
                BufferKeysOf<O>,
        ): Effect.Effect<LiveHandle<unknown>, CallFailure, Scope.Scope | Capability.Live>;
    };
    /**
     * Attaches to a live query that already exists on the server. It is never restarted, and what
     * it selects, filters and fetches was fixed when it was registered, so its options have none
     * of `restart`, `select`, `where` or `fetch`.
     */
    readonly liveOf: {
        <D extends AnyDecoder>(
            id: LiveQueryId,
            options: LiveOfFields & WithDecoder<D>,
        ): Effect.Effect<
            LiveHandle<Decoded<D>, SurrealDecodeError, DecoderServices<D>>,
            CallFailure,
            Scope.Scope | Capability.Live
        >;
        <const O extends LiveOfOptions = LiveOfOptions>(
            id: LiveQueryId,
            options?: LiveOfOptions &
                O &
                NoIndexSignature<O> &
                OnlyKeysOf<O, LiveOfOptions> &
                BufferKeysOf<O>,
        ): Effect.Effect<LiveHandle<unknown>, CallFailure, Scope.Scope | Capability.Live>;
    };
}

// ---------------------------------------------------------------------------------------------
// The implementation
// ---------------------------------------------------------------------------------------------

/**
 * What the client keeps of one session, to restore it on a new socket. Internal: the caller is
 * shown none of it (decision 35). The fields change only after the server has answered the call
 * that changes them.
 */
export interface SessionState {
    /** `undefined` for the session every connection has. */
    readonly id: SessionId | undefined;
    namespace: Namespace | undefined;
    database: Database | undefined;
    readonly variables: Map<string, unknown>;
    token: AccessToken | undefined;
    refresh: RefreshToken | undefined;
    /**
     * Asked again after every reconnect when there is no token, while the session is the
     * provider's: the caller's own `signin`, `signup` or `authenticate` makes it the caller's, and
     * lets the provider go, so that nothing, a fork included, signs it in as the provider again
     * (2.2.2's `authOverriden`). `invalidate` and `reset` do not give it back.
     */
    provider: Effect.Effect<Credentials, SurrealAuthResolverError> | undefined;
    /** Set when the session is detached; its calls are refused from then on. */
    closed: boolean;
}

/**
 * How a session copies a variable's value: the transport's round trip through the codec it
 * writes with (N16), so that `set`, a fork and a restore send what a binding of the same value
 * sends. The caller's object is neither kept nor frozen, so a later change of it, or of a value
 * read back, changes nothing the SDK sends.
 */
type Copy = (value: unknown) => unknown;

/** A copy of a value the caller gives: one the codec cannot carry fails, and nothing is sent. */
const accepted = (
    copy: Copy,
    name: string,
    value: unknown,
): Effect.Effect<unknown, SurrealEncodeError> =>
    Effect.try({
        try: () => copy(value),
        catch: (cause) => new SurrealEncodeError({ path: `variables.${name}`, cause }),
    });

/**
 * A copy of a value the SDK holds, to hand out. It was carried once already; should the codec
 * refuse it now, the value is given as it is held rather than thrown.
 */
const handedOut = (copy: Copy, value: unknown): unknown => {
    try {
        return copy(value);
    } catch {
        return value;
    }
};

/** Fresh copies of every variable a session holds. */
const variablesOf = (copy: Copy, variables: Map<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Array.from(variables, ([name, value]) => [name, handedOut(copy, value)]));

/** The state of a session that was just made, from its options. Nothing is sent. */
export const stateOf = (
    copy: Copy,
    id: SessionId | undefined,
    options: SessionOptions = {},
): SessionState => ({
    id,
    namespace: options.namespace,
    database: options.database,
    variables: new Map(
        Object.entries(options.variables ?? {}).map(([name, value]) => [
            name,
            handedOut(copy, value),
        ]),
    ),
    token: options.auth?._tag === "Token" ? options.auth.token : undefined,
    refresh: undefined,
    provider: options.auth?._tag === "Provider" ? options.auth.credentials : undefined,
    closed: false,
});

/**
 * The parameters of a sign-in or sign-up, as 2.2.2 sends them (`build-rpc-auth.ts`). The password
 * is exposed here, into the one call that sends it, and nowhere else.
 */
const credentialsOf = (credentials: Credentials): Bindings =>
    "username" in credentials
        ? {
              user: credentials.username,
              pass: Redacted.value(credentials.password),
              ...(credentials.namespace === undefined ? {} : { ns: credentials.namespace }),
              ...(credentials.database === undefined ? {} : { db: credentials.database }),
          }
        : {
              ...credentials.variables,
              ac: credentials.access,
              ns: credentials.namespace,
              db: credentials.database,
          };

const isFields = (value: unknown): value is Readonly<Record<string, unknown>> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The tokens of a sign-in's answer: a token alone (a server before 3.0), or an access token and a
 * refresh token. Each is made `Redacted` at once. An answer with no token is a frame the client
 * cannot read; the error does not hold the answer, which may hold a secret.
 */
const tokensOf = (answer: unknown): Effect.Effect<Tokens, SurrealProtocolError> => {
    const access =
        typeof answer === "string" ? answer : isFields(answer) ? answer.access : undefined;
    if (typeof access !== "string") {
        return Effect.fail(
            new SurrealProtocolError({
                reason: "unexpected-answer",
                cause: "a sign-in with no token",
            }),
        );
    }
    const refresh = isFields(answer) ? answer.refresh : undefined;
    return Effect.succeed(
        Object.freeze({
            access: AccessToken(Redacted.make(access)),
            refresh: typeof refresh === "string" ? RefreshToken(Redacted.make(refresh)) : undefined,
        }),
    );
};

/**
 * A server's refusal of a token, read by its kind: `NotAllowed` with an `Auth` detail. Every
 * other failure is kept as it is.
 */
const authenticationOf = <E extends { readonly _tag: string }>(
    error: E,
): E | SurrealAuthenticationError => {
    if (!(error instanceof SurrealNotAllowedError) || error.details?.kind !== "Auth") return error;
    return new SurrealAuthenticationError({
        details: error.details.details,
        message: error.message,
    });
};

/**
 * A server's refusal of a sign-in or a sign-up, read by its kind. Besides a refused token, a
 * record access whose `SIGNIN` or `SIGNUP` clause gives no record is answered `NotFound` with no
 * detail, or a `Record` one, by SurrealDB 3.3 ("No record was returned"): the credentials matched
 * nothing, so the sign-in was refused. A `NotFound` of a namespace, a database or a table is not
 * a refusal, and is kept.
 */
const signInRefusalOf = <E extends { readonly _tag: string }>(
    error: E,
): E | SurrealAuthenticationError =>
    error instanceof SurrealNotFoundError &&
    (error.details === undefined || error.details.kind === "Record")
        ? new SurrealAuthenticationError({ details: undefined, message: error.message })
        : authenticationOf(error);

/** One call of a restore: its method, its parameters and the session it belongs to. */
export type RestoreCall<E> = (
    method: "attach" | "use" | "let" | "authenticate" | "signin",
    params: ReadonlyArray<unknown>,
    session: SessionId | undefined,
) => Effect.Effect<unknown, E>;

/** What a restore can fail with beyond its calls: a refused sign-in, or the provider's failure. */
export type RestoreFailure<E> =
    | E
    | SurrealAuthenticationError
    | SurrealAuthResolverError
    | SurrealProtocolError;

/**
 * Restores one session on a socket (decision 24): attach it, select its namespace and database,
 * set its variables, and authenticate it with its token, or else with its provider. On the first
 * socket a refused token fails the restore. On a later one the token is let go of instead, so the
 * session is unauthenticated, or signed in by its provider, from the next attempt on.
 */
export const restore = <E extends { readonly _tag: string }>(
    state: SessionState,
    call: RestoreCall<E>,
    first: boolean,
    attached = false,
): Effect.Effect<void, RestoreFailure<E>> =>
    Effect.gen(function* () {
        if (state.closed) return;
        if (state.id !== undefined && !attached) yield* call("attach", [], state.id);
        if (state.namespace !== undefined || state.database !== undefined) {
            yield* call("use", [state.namespace, state.database], state.id);
        }
        for (const [name, value] of state.variables) {
            yield* call("let", [name, value], state.id);
        }
        const token = state.token;
        if (token !== undefined) {
            const exit = yield* Effect.exit(
                Effect.mapError(
                    call("authenticate", [Redacted.value(token)], state.id),
                    authenticationOf,
                ),
            );
            if (exit._tag === "Success") return;
            if (first || state.provider === undefined) {
                // A later socket lets a refused token go, and says so by failing this attempt.
                if (!first) state.token = undefined;
                return yield* exit;
            }
            state.token = undefined;
        }
        if (state.provider !== undefined) {
            const credentials = yield* state.provider;
            const answer = yield* Effect.mapError(
                call("signin", [credentialsOf(credentials)], state.id),
                signInRefusalOf,
            );
            const tokens = yield* tokensOf(answer);
            state.token = tokens.access;
            state.refresh = tokens.refresh;
        }
    });

/** The calls of a session that the transaction and live-query lane implements. */
export type SessionParts = Pick<Session, "transaction" | "withTransaction" | "live" | "liveOf">;

/** How the connection makes a new session from options: what `fork` is built on. */
export type NewSession = (
    options?: SessionOptions,
) => Effect.Effect<Session, SessionFailure, Scope.Scope | Capability.Sessions>;

/** The options that make a new session like this one is now. */
const forkOptions = (copy: Copy, state: SessionState): SessionOptions => {
    const auth =
        state.token !== undefined
            ? Auth.token(state.token)
            : state.provider !== undefined
              ? Auth.provider(state.provider)
              : undefined;
    return {
        ...(state.namespace === undefined ? {} : { namespace: state.namespace }),
        ...(state.database === undefined ? {} : { database: state.database }),
        variables: variablesOf(copy, state.variables),
        ...(auth === undefined ? {} : { auth }),
    };
};

/** The session's own calls: selection, variables and authentication, then every query call. */
export const session = (
    route: Route,
    state: SessionState,
    parts: SessionParts,
    newSession: NewSession,
): Session => {
    const use = operation("use")(function* (target: {
        readonly namespace?: Namespace;
        readonly database?: Database;
    }) {
        const answer = yield* send(route, "use", [target.namespace, target.database]);
        // A server of 3.x answers what it selected, its defaults included; one of 2.x answers
        // nothing, and then what was asked is what is selected.
        const chosen = isFields(answer) ? answer : undefined;
        const namespace = chosen?.namespace;
        const database = chosen?.database;
        state.namespace =
            typeof namespace === "string"
                ? Namespace(namespace)
                : (target.namespace ?? state.namespace);
        state.database =
            typeof database === "string" ? Database(database) : (target.database ?? state.database);
    });

    const set = operation("set")(function* (name: string, value: unknown) {
        const copied = yield* accepted(route.transport.copy, name, value);
        yield* send(route, "let", [name, copied]);
        state.variables.set(name, copied);
    });

    const unset = operation("unset")(function* (name: string) {
        yield* send(route, "unset", [name]);
        state.variables.delete(name);
    });

    /**
     * A call that changes who the session is, and was written with no answer, may have changed
     * it: the session's identity is no longer known, so none is kept, and a `fork` hands on none
     * rather than the earlier one. The provider is let go of too, as a sign-in by the caller does.
     */
    const identityCall = <A, E extends SurrealError>(call: Effect.Effect<A, E>) =>
        Effect.tapError(call, (error) =>
            Effect.sync(() => {
                if (deliveryOf(error) !== "outcome-unknown") return;
                state.token = undefined;
                state.refresh = undefined;
                state.provider = undefined;
            }),
        );

    /** A sign-in or a sign-up: its tokens are kept, to authenticate the session again later. */
    const signWith = (method: "signin" | "signup", credentials: Credentials) =>
        Effect.gen(function* () {
            const answer = yield* Effect.mapError(
                identityCall(send(route, method, [credentialsOf(credentials)])),
                signInRefusalOf,
            );
            const tokens = yield* tokensOf(answer);
            state.token = tokens.access;
            state.refresh = tokens.refresh;
            state.provider = undefined;
            return tokens;
        });

    const signin = operation("signin")(function* (credentials: Credentials) {
        return yield* signWith("signin", credentials);
    });
    const signup = operation("signup")(function* (credentials: Credentials) {
        return yield* signWith("signup", credentials);
    });

    const authenticate = operation("authenticate")(function* (token: AccessToken) {
        yield* Effect.mapError(
            identityCall(send(route, "authenticate", [Redacted.value(token)])),
            authenticationOf,
        );
        // Another identity's access token: the refresh token of the one it replaces is let go
        // of, so that a reconnect or a `revoke` never pairs it with this one.
        state.token = token;
        state.refresh = undefined;
        state.provider = undefined;
    });

    const invalidate = operation("invalidate")(function* () {
        yield* send(route, "invalidate");
        state.token = undefined;
        state.refresh = undefined;
    });

    const reset = operation("reset")(function* () {
        yield* send(route, "reset");
        state.namespace = undefined;
        state.database = undefined;
        state.variables.clear();
        state.token = undefined;
        state.refresh = undefined;
    });

    const revoke = operation("revoke")(function* (tokens?: Tokens) {
        const access = tokens === undefined ? state.token : tokens.access;
        const refresh = tokens === undefined ? state.refresh : tokens.refresh;
        if (refresh === undefined) return;
        yield* requireFeature(route, "refresh-tokens");
        // The tokens are exposed here, into the one call that sends them.
        yield* send(route, "revoke", [
            {
                ...(access === undefined ? {} : { access: Redacted.value(access) }),
                refresh: Redacted.value(refresh),
            },
        ]);
        if (
            state.refresh !== undefined &&
            Redacted.value(state.refresh) === Redacted.value(refresh)
        ) {
            state.refresh = undefined;
        }
    });

    const sqlOf = (dialect: SqlDialect) =>
        operation(dialect)(function* (statements: SqlStatements, options?: SqlOptions) {
            yield* requireFeature(route, "sql-dialects");
            const answer = yield* send(route, dialect, sqlParams(statements, options));
            return yield* readSqlResult(answer);
        });

    const fork = operation("fork")(function* () {
        // Admitted as every call that reaches the server: a detached session forks nothing.
        yield* route.admit;
        return yield* newSession(forkOptions(route.transport.copy, state));
    });

    const calls: Session = {
        ...queryable<never>(route),
        id: state.id,
        namespace: Effect.sync(() => state.namespace),
        database: Effect.sync(() => state.database),
        variables: Effect.sync(() =>
            Object.freeze(variablesOf(route.transport.copy, state.variables)),
        ),
        accessToken: Effect.sync(() => state.token),
        closed: Effect.sync(() => state.closed),
        reset: reset(),
        revoke,
        pgsql: sqlOf("pgsql"),
        mysql: sqlOf("mysql"),
        fork: fork(),
        use,
        set,
        unset,
        signin,
        signup,
        authenticate,
        invalidate: invalidate(),
        transaction: parts.transaction,
        withTransaction: parts.withTransaction,
        live: parts.live,
        liveOf: parts.liveOf,
    };
    return Object.freeze(calls);
};

/**
 * Sessions: the calls of one session, its sign-in, and its start (decision 24).
 *
 * A session's state, its namespace and database, its variables and how it is authenticated, is
 * held by the transport, which learns it from the calls it carries and restores it after a
 * reconnect: the client keeps no copy, and reads it through the transport's read-only `session`
 * view (N03). `start` selects, sets and authenticates a new session once. A token is kept as
 * `Redacted` and exposed only into the one call that sends it, so it does not print. A record
 * sign-in's variables are sent and not kept.
 */
import type { RecordId, Table } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { SessionApi } from "./Api.ts";
import {
    type AccessName,
    AccessToken,
    type Database,
    type LiveQueryId,
    type Namespace,
    RefreshToken,
    type SessionId,
} from "./Brand.ts";
import type * as Capability from "./Capability.ts";
import {
    type CallFailure,
    type SessionFailure,
    type SignInFailure,
    SurrealAuthenticationError,
    type SurrealAuthResolverError,
    type SurrealDecodeError,
    SurrealEncodeError,
    SurrealNotAllowedError,
    SurrealNotFoundError,
    SurrealProtocolError,
    type SurrealUnsupportedFeatureError,
    SurrealUsageError,
} from "./errors.ts";
import { sessionApiOf } from "./internal/api.ts";
import { signinParams } from "./internal/sessions.ts";
import type { LiveFields, LiveHandle, LiveOptions, LiveQueryFields } from "./Live.ts";
import {
    type Answer,
    type AnyDecoder,
    type Bindings,
    type BoundQuery,
    type Decoded,
    type DecoderServices,
    type NoIndexSignature,
    type OnlyKeysOf,
    type Queryable,
    queryable,
    type RunFields,
    type RunOptions,
    runOn,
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
import type { SessionView, Subscribable } from "./transport/Transport.ts";

export type Credentials =
    | {
          readonly username: string;
          readonly password: Redacted.Redacted<string>;
          /** A system user signing in through an access method: 2.2.2's `AccessSystemAuth`. */
          readonly access?: AccessName;
          readonly namespace?: Namespace;
          readonly database?: Database;
      }
    | {
          readonly access: AccessName;
          readonly namespace: Namespace;
          readonly database: Database;
          readonly variables: Bindings;
      }
    /** A bearer access method's key: 2.2.2's `AccessBearerAuth`. The key does not print. */
    | {
          readonly access: AccessName;
          readonly key: Redacted.Redacted<string>;
          readonly namespace?: Namespace;
          readonly database?: Database;
      };

/**
 * What a credentials provider gives, 2.2.2's `ProvidedAuth`: credentials to sign in with, an
 * access token to authenticate with as it is, or `undefined` for no authentication, which is
 * 2.2.2's `null`.
 */
export type ProvidedAuth = Credentials | AccessToken | undefined;

export interface Tokens {
    readonly access: AccessToken;
    readonly refresh: RefreshToken | undefined;
}

/** Tokens that can be exchanged for new ones: an access token and its refresh token. */
export interface RefreshableTokens {
    readonly access: AccessToken;
    readonly refresh: RefreshToken;
}

/** What a session has selected, as its transport holds it: 2.2.2's `using` event's payload. */
export interface Using {
    readonly namespace: Namespace | undefined;
    readonly database: Database | undefined;
}

export type Auth =
    | { readonly _tag: "Token"; readonly token: AccessToken }
    /**
     * Asked for the session's first sign-in, again after a reconnect when the session's token is
     * no longer valid, and again `expiryMargin` before its access token expires, 60 seconds by
     * default, which renews it (`SurrealConfig.expiryMargin`, `internal/renewal.ts`). Over HTTP,
     * and for a request to an endpoint, it is also asked when the server refuses the token with
     * 401. It is never asked for a request otherwise, and only for a session it signed in: one
     * the caller signed in itself since is not signed in as the provider. It must be safe to
     * repeat.
     */
    | {
          readonly _tag: "Provider";
          readonly credentials: Effect.Effect<ProvidedAuth, SurrealAuthResolverError>;
      };

/** The two ways to authenticate a session. */
export const Auth: {
    readonly token: (token: AccessToken) => Auth;
    readonly provider: (credentials: Effect.Effect<ProvidedAuth, SurrealAuthResolverError>) => Auth;
} = Object.freeze({
    token: (token: AccessToken): Auth => Object.freeze({ _tag: "Token", token }),
    provider: (credentials: Effect.Effect<ProvidedAuth, SurrealAuthResolverError>): Auth =>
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
    /** Native function execution belongs to a session. Use a bound query inside a transaction. */
    readonly run: {
        <D extends AnyDecoder>(
            name: string,
            args: ReadonlyArray<unknown>,
            options: WithDecoder<D> & { readonly functionVersion?: never },
        ): Answer<D, CallFailure>;
        <D extends AnyDecoder>(
            name: string,
            args: ReadonlyArray<unknown>,
            options: RunFields & WithDecoder<D>,
        ): Answer<D, CallFailure | SurrealUnsupportedFeatureError>;
        <const O extends RunOptions = RunOptions>(
            name: string,
            args?: ReadonlyArray<unknown>,
            options?: WithoutDecoder &
                RunFields &
                O &
                NoIndexSignature<O> &
                OnlyKeysOf<O, RunOptions> & { readonly functionVersion?: never },
        ): Effect.Effect<unknown, CallFailure>;
        <const O extends RunOptions = RunOptions>(
            name: string,
            args: ReadonlyArray<unknown> | undefined,
            options?: WithoutDecoder &
                RunFields &
                O &
                NoIndexSignature<O> &
                OnlyKeysOf<O, RunOptions>,
        ): Effect.Effect<unknown, CallFailure | SurrealUnsupportedFeatureError>;
    };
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
    /**
     * The tokens the session is authenticated with, to read and to watch (2.2.2's `auth` event,
     * ruling 4): `changes` gives them now, then each time the transport holds others, after a
     * sign-in, a restore, a renewal or an `invalidate`. Nothing to write (decision 35).
     */
    readonly tokens: Subscribable<Tokens | undefined>;
    /**
     * The namespace and database the session has selected, to read and to watch (2.2.2's `using`
     * event, ruling 4): `changes` gives them now, then each time they change.
     */
    readonly using: Subscribable<Using>;
    /** True once the session was detached: its calls are refused from then on. */
    readonly closed: Effect.Effect<boolean>;
    /**
     * As `Queryable`'s `api`, and with `endpoint: true` each call goes to the server's `/api`
     * endpoint, as 2.2.2's calls over HTTP did: it needs no right to run a query, and needs
     * `Capability.Endpoints` and a selected namespace and database.
     */
    readonly api: SessionApi;
    readonly use: (target: {
        readonly namespace?: Namespace;
        readonly database?: Database;
    }) => Effect.Effect<void, CallFailure>;
    readonly set: (name: string, value: unknown) => Effect.Effect<void, CallFailure>;
    readonly unset: (name: string) => Effect.Effect<void, CallFailure>;
    readonly signin: (credentials: Credentials) => Effect.Effect<Tokens, SignInFailure>;
    readonly signup: (credentials: Credentials) => Effect.Effect<Tokens, SignInFailure>;
    readonly authenticate: (token: AccessToken) => Effect.Effect<void, SignInFailure>;
    /**
     * Exchanges a refresh token for new tokens, and authenticates the session with them: 2.2.2's
     * `authenticate(tokens)`. The refresh token given is spent, and one whose outcome is unknown
     * is never sent again. SurrealDB 3.0 or later.
     */
    readonly refresh: (
        tokens: RefreshableTokens,
    ) => Effect.Effect<Tokens, SignInFailure | SurrealUnsupportedFeatureError>;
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
 * What the client keeps of one session: its id, and whether it was detached. Everything else a
 * session is, the transport holds (N03). Internal: the caller is shown none of it (decision 35).
 */
export interface SessionState {
    /** `undefined` for the session every connection has. */
    readonly id: SessionId | undefined;
    /** Set when the session is detached; its calls are refused from then on. */
    closed: boolean;
    /**
     * How many calls the caller has made that change who the session is: a sign-in, a sign-up,
     * an `authenticate`, a `refresh`, an `invalidate` or a `reset`. Counted when the call is made,
     * before it is written, so that a renewal before expiry begun before one is refused at write
     * time (`renewalSignIn`): the caller is the one owner of who the session is.
     */
    identities: number;
}

/** How a new session is started, from its options: read once by `start`, and not kept. */
export interface SessionStart {
    readonly id: SessionId | undefined;
    readonly namespace: Namespace | undefined;
    readonly database: Database | undefined;
    readonly variables: ReadonlyMap<string, unknown>;
    readonly token: AccessToken | undefined;
    /** The provider the start signs in with, then hands to the transport. */
    readonly provider: Effect.Effect<ProvidedAuth, SurrealAuthResolverError> | undefined;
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

/** The state of a session that was just made. Nothing is sent. */
export const stateOf = (id: SessionId | undefined): SessionState => ({
    id,
    closed: false,
    identities: 0,
});

/** How a session is started, from its options, each read by its name. Nothing is sent. */
export const startOf = (
    copy: Copy,
    id: SessionId | undefined,
    options: SessionOptions = {},
): SessionStart => {
    const auth = options.auth;
    return {
        id,
        namespace: options.namespace,
        database: options.database,
        variables: new Map(
            Object.entries(options.variables ?? {}).map(([name, value]) => [
                name,
                handedOut(copy, value),
            ]),
        ),
        token: auth?._tag === "Token" ? auth.token : undefined,
        provider: auth?._tag === "Provider" ? auth.credentials : undefined,
    };
};

/**
 * The parameters of a sign-in or sign-up, as 2.2.2 sends them (`build-rpc-auth.ts`): one reader,
 * the transport's, so that a restore sends what the caller's sign-in sent. The password and a
 * bearer key are exposed there, into the one call that sends them, and nowhere else.
 */
const credentialsOf = (credentials: Credentials): Bindings => signinParams(credentials);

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
    return new SurrealAuthenticationError(
        {
            details: error.details.details,
            message: error.message,
        },
        error,
    );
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
        ? new SurrealAuthenticationError({ details: undefined, message: error.message }, error)
        : authenticationOf(error);

/** One call of a start: its method, its parameters and the session it belongs to. */
export type RestoreCall<E> = (
    method: "attach" | "use" | "let" | "authenticate" | "signin",
    params: ReadonlyArray<unknown>,
    session: SessionId | undefined,
) => Effect.Effect<unknown, E>;

/** What a start can fail with beyond its calls: a refused sign-in, or the provider's failure. */
export type RestoreFailure<E> =
    | E
    | SurrealAuthenticationError
    | SurrealAuthResolverError
    | SurrealProtocolError;

/**
 * Starts one session (decision 23): attach it, select its namespace and database, set its
 * variables, and authenticate it with its token, or else sign in with its provider. A refused
 * token fails the start. The transport learns from these calls what the session is, the tokens of
 * the sign-in included, and restores it from that after a reconnect (decision 24).
 */
export const restore = <E extends { readonly _tag: string }>(
    start: SessionStart,
    call: RestoreCall<E>,
    attached = false,
): Effect.Effect<void, RestoreFailure<E>> =>
    Effect.gen(function* () {
        if (start.id !== undefined && !attached) yield* call("attach", [], start.id);
        if (start.namespace !== undefined || start.database !== undefined) {
            yield* call("use", [start.namespace, start.database], start.id);
        }
        for (const [name, value] of start.variables) {
            yield* call("let", [name, value], start.id);
        }
        if (start.token !== undefined) {
            yield* Effect.mapError(
                call("authenticate", [Redacted.value(start.token)], start.id),
                authenticationOf,
            );
            return;
        }
        if (start.provider !== undefined) {
            const provided = yield* start.provider;
            // No authentication: the session starts anonymous.
            if (provided === undefined) return;
            if (Redacted.isRedacted(provided)) {
                yield* Effect.mapError(
                    call("authenticate", [Redacted.value(provided)], start.id),
                    authenticationOf,
                );
                return;
            }
            const answer = yield* Effect.mapError(
                call("signin", [credentialsOf(provided)], start.id),
                signInRefusalOf,
            );
            yield* tokensOf(answer);
        }
    });

/** The calls of a session that the transaction and live-query lane implements. */
export type SessionParts = Pick<Session, "transaction" | "withTransaction" | "live" | "liveOf">;

/** How the connection makes a new session from options: what `fork` is built on. */
export type NewSession = (
    options?: SessionOptions,
) => Effect.Effect<Session, SessionFailure, Scope.Scope | Capability.Sessions>;

/** The options that make a new session like this one is now, as its transport holds it. */
const forkOptions = (view: SessionView | undefined): SessionOptions => {
    if (view === undefined) return {};
    const auth =
        view.access !== undefined
            ? Auth.token(view.access)
            : view.provider !== undefined
              ? Auth.provider(view.provider)
              : undefined;
    return {
        ...(view.namespace === undefined ? {} : { namespace: view.namespace }),
        ...(view.database === undefined ? {} : { database: view.database }),
        variables: view.variables,
        ...(auth === undefined ? {} : { auth }),
    };
};

/** The tokens a session's view holds. */
const tokensHeld = (view: SessionView | undefined): Tokens | undefined =>
    view?.access === undefined
        ? undefined
        : Object.freeze({ access: view.access, refresh: view.refresh });

const sameSecret = (
    a: Redacted.Redacted<string> | undefined,
    b: Redacted.Redacted<string> | undefined,
): boolean =>
    a === undefined || b === undefined ? a === b : Redacted.value(a) === Redacted.value(b);

const sameTokens = (a: Tokens | undefined, b: Tokens | undefined): boolean =>
    a === undefined || b === undefined
        ? a === b
        : sameSecret(a.access, b.access) && sameSecret(a.refresh, b.refresh);

/** The selection a session's view holds. */
const usingHeld = (view: SessionView | undefined): Using =>
    Object.freeze({ namespace: view?.namespace, database: view?.database });

const sameUsing = (a: Using, b: Using): boolean =>
    a.namespace === b.namespace && a.database === b.database;

/**
 * One part of a session's view, to read and to watch: `changes` gives it now, then each time it
 * differs from the last it gave.
 */
const watchedAs = <A>(
    watched: Subscribable<SessionView | undefined>,
    part: (view: SessionView | undefined) => A,
    same: (a: A, b: A) => boolean,
): Subscribable<A> =>
    Object.freeze({
        current: Effect.map(watched.current, part),
        changes: Stream.changesWith(Stream.map(watched.changes, part), same),
    });

/** A sign-in or a sign-up: the transport keeps its tokens, and the caller is given them. */
const signWith = (route: Route, method: "signin" | "signup", credentials: Credentials) =>
    Effect.gen(function* () {
        // 2.2.2 refused a database without its namespace before anything was sent
        // (`MissingNamespaceDatabaseError`); so does 3.0, as a tagged failure.
        if (
            !("variables" in credentials) &&
            credentials.database !== undefined &&
            credentials.namespace === undefined
        ) {
            return yield* new SurrealEncodeError({
                path: "namespace",
                cause: "a database is named without its namespace",
            });
        }
        const answer = yield* Effect.mapError(
            send(route, method, [credentialsOf(credentials)]),
            signInRefusalOf,
        );
        return yield* tokensOf(answer);
    });

/** An `authenticate` with a token. */
const authenticateWith = (route: Route, token: AccessToken) =>
    Effect.gen(function* () {
        // A caller without types may give text, or 2.2.2's pair of tokens: a tagged failure,
        // and nothing is sent, rather than a throw from reading a secret that is not one.
        const exposed = yield* Effect.try({
            try: () => Redacted.value(token),
            catch: (cause) => new SurrealEncodeError({ path: "token", cause }),
        });
        yield* Effect.mapError(send(route, "authenticate", [exposed]), authenticationOf);
    });

/**
 * How a renewal before expiry authenticates a session with what its provider gave, begun when the
 * caller had made `identities` calls that change who the session is. The call is refused at write
 * time, unsent, once the caller has made another, so a sign-in of the caller's that came while
 * the provider was answering is never replaced by the provider's identity. The refusal is a
 * `session-closed` usage error, which the renewal does not report: it reads `superseded` instead.
 */
export const renewalSignIn = (route: Route, state: SessionState) => {
    const since = (identities: number): Route => ({
        ...route,
        recheck: () =>
            route.recheck?.() ??
            (state.identities === identities
                ? undefined
                : new SurrealUsageError({ reason: "session-closed" })),
    });
    return {
        identities: Effect.sync(() => state.identities),
        superseded: (identities: number) => Effect.sync(() => state.identities !== identities),
        signin: (credentials: Credentials, identities: number) =>
            signWith(since(identities), "signin", credentials),
        authenticate: (token: AccessToken, identities: number) =>
            authenticateWith(since(identities), token),
    };
};

/** The session's own calls: selection, variables and authentication, then every query call. */
export const session = (
    route: Route,
    state: SessionState,
    parts: SessionParts,
    newSession: NewSession,
): Session => {
    /** What the transport holds of this session: the one source of its state (N03). */
    const watched = route.transport.session(state.id);
    const view = watched.current;

    const use = operation("use")(function* (target: {
        readonly namespace?: Namespace;
        readonly database?: Database;
    }) {
        yield* send(route, "use", [target.namespace, target.database]);
    });

    const set = operation("set")(function* (name: string, value: unknown) {
        const copied = yield* accepted(route.transport.copy, name, value);
        yield* send(route, "let", [name, copied]);
    });

    const unset = operation("unset")(function* (name: string) {
        yield* send(route, "unset", [name]);
    });

    /** A call of the caller's that changes who the session is: counted before it is made. */
    const counted = Effect.sync(() => {
        state.identities += 1;
    });

    const signin = operation("signin")(function* (credentials: Credentials) {
        yield* counted;
        return yield* signWith(route, "signin", credentials);
    });
    const signup = operation("signup")(function* (credentials: Credentials) {
        yield* counted;
        return yield* signWith(route, "signup", credentials);
    });

    const authenticate = operation("authenticate")(function* (token: AccessToken) {
        yield* counted;
        yield* authenticateWith(route, token);
    });

    const refresh = operation("refresh")(function* (tokens: RefreshableTokens) {
        yield* counted;
        yield* requireFeature(route, "refresh-tokens");
        // The tokens are exposed here, into the one call that sends them.
        const answer = yield* Effect.mapError(
            send(route, "refresh", [
                { access: Redacted.value(tokens.access), refresh: Redacted.value(tokens.refresh) },
            ]),
            authenticationOf,
        );
        return yield* tokensOf(answer);
    });

    const invalidate = operation("invalidate")(function* () {
        yield* counted;
        yield* send(route, "invalidate");
    });

    const reset = operation("reset")(function* () {
        yield* counted;
        yield* send(route, "reset");
    });

    const revoke = operation("revoke")(function* (tokens?: Tokens) {
        const held = tokens === undefined ? yield* view : undefined;
        const access = tokens === undefined ? held?.access : tokens.access;
        const refresh = tokens === undefined ? held?.refresh : tokens.refresh;
        if (refresh === undefined) return;
        yield* requireFeature(route, "refresh-tokens");
        // The tokens are exposed here, into the one call that sends them.
        yield* send(route, "revoke", [
            {
                ...(access === undefined ? {} : { access: Redacted.value(access) }),
                refresh: Redacted.value(refresh),
            },
        ]);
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
        const held = yield* view;
        const forked = yield* newSession(forkOptions(held));
        // A fork of the provider's session, made with its token, is the provider's too, as 2.2.2's
        // clone kept the connection's provider: a restore or a renewal before expiry asks it.
        const provider = held?.access === undefined ? undefined : held.provider;
        const credentials = route.transport.credentials;
        if (provider !== undefined && credentials !== undefined) {
            yield* credentials(forked.id, provider);
        }
        return forked;
    });

    const calls: Session = {
        ...queryable<never>(route),
        run: runOn(route),
        id: state.id,
        namespace: Effect.map(view, (held) => held?.namespace),
        database: Effect.map(view, (held) => held?.database),
        variables: Effect.map(view, (held) => Object.freeze({ ...held?.variables })),
        accessToken: Effect.map(view, (held) => held?.access),
        tokens: watchedAs(watched, tokensHeld, sameTokens),
        using: watchedAs(watched, usingHeld, sameUsing),
        closed: Effect.sync(() => state.closed),
        api: sessionApiOf(route, {
            namespace: Effect.map(view, (held) => held?.namespace),
            database: Effect.map(view, (held) => held?.database),
        }),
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
        refresh,
        invalidate: invalidate(),
        transaction: parts.transaction,
        withTransaction: parts.withTransaction,
        live: parts.live,
        liveOf: parts.liveOf,
    };
    return Object.freeze(calls);
};

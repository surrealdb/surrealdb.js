/**
 * What a transport knows of each session, learned from the calls it carried (decision 24).
 *
 * The server keeps a session's state: its namespace and database, its variables and its
 * authentication. A WebSocket's server forgets all of it when the socket ends, and an HTTP server
 * never holds it. So the transport keeps a ledger of what each session asked for, from the calls
 * that went through it and their outcomes, and nothing else: over HTTP it sends that state with
 * each call, as 2.2.2 does (`engine/http.ts:280-330`), and over WebSocket it restores it on every
 * new socket before the calls that waited are released.
 *
 * The ledger never holds a sign-in's credentials, so a sign-in or a sign-up is never sent again.
 * A refresh token is spent before it is sent, and a refresh whose outcome is unknown leaves it
 * spent, because a refresh token can be single-use: so no refresh is sent twice. Both rules are in
 * the types: the restore can authenticate with a token, with the application's credentials
 * provider, or with a `Spent` refresh, which only `spend` makes and which it makes once.
 *
 * Pure: no Effect but the `Redacted` wrapper of a token, no I/O, no clock. The time is given.
 */

import type { ValueCodec } from "@surrealdb/sqon";
import type * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { AccessToken, Database, Namespace, RefreshToken, type SessionId } from "../Brand.ts";
import type { RpcMethod, SurrealAuthResolverError } from "../errors.ts";
import type { Credentials, ProvidedAuth } from "../Session.ts";
import type { SessionView } from "../transport/Transport.ts";
import { EXPIRY_MARGIN, expiryOf, renewalDelay } from "./tokens.ts";

/** A session as the transport names it: the connection's own, or one it attached. */
export type SessionKey = SessionId | undefined;

/** One call the ledger is told of: its method, its parameters and its session. */
export interface Observed {
    readonly method: RpcMethod;
    readonly params?: ReadonlyArray<unknown>;
    readonly session?: SessionId;
}

/**
 * How a call ended, as far as its effect on the session goes.
 *
 * - `answered`: the server answered with a result.
 * - `refused`: the server answered with an error, or the call was never sent. Nothing changed.
 * - `unknown`: it was written and no answer came. It may have been applied.
 */
export type Delivered =
    | { readonly kind: "answered"; readonly value: unknown }
    | { readonly kind: "refused" }
    | { readonly kind: "unknown" };

/**
 * The application's credentials provider. Asked again at a restore after a reconnect, when the
 * session's token is no longer valid, and by the client's renewal before the token expires.
 */
export type Provider = Effect.Effect<ProvidedAuth, SurrealAuthResolverError>;

/**
 * The call that authenticates a session with what its provider gave: a sign-in with credentials,
 * an `authenticate` with a token, or none for no authentication (2.2.2's `ProvidedAuth`).
 */
export const providedCall = (
    provided: ProvidedAuth,
):
    | { readonly method: "signin"; readonly params: ReadonlyArray<unknown> }
    | {
          readonly method: "authenticate";
          readonly params: ReadonlyArray<unknown>;
          readonly token: AccessToken;
      }
    | undefined => {
    if (provided === undefined) return undefined;
    if (Redacted.isRedacted(provided)) {
        return { method: "authenticate", params: authenticateParams(provided), token: provided };
    }
    return { method: "signin", params: [signinParams(provided)] };
};

/** What an HTTP call carries of its session, and what the client reads of it (N03). */
export type { SessionView } from "../transport/Transport.ts";

/** The tokens of a session, as the server gave them. */
export interface Tokens {
    readonly access: AccessToken;
    readonly refresh: RefreshToken | undefined;
}

/**
 * A refresh token taken out of the ledger to be sent. Made only by `spend`, which takes the
 * token out as it makes one, so a refresh token is spent once: a `refresh` call of the restore
 * needs one, and a second `spend` of the same session finds nothing to give.
 */
class SpentRecord {
    readonly #spent = true;
    readonly access: AccessToken;
    readonly refresh: RefreshToken;

    constructor(access: AccessToken, refresh: RefreshToken) {
        this.access = access;
        this.refresh = refresh;
        Object.freeze(this);
    }

    /** True for every record `spend` made. It reads a private field. */
    get genuine(): boolean {
        return this.#spent;
    }
}
export type Spent = SpentRecord;

/**
 * The ways a restore can authenticate a session, in the order of decision 24: a valid access
 * token, then the application's credentials provider, then an unspent refresh token. The order
 * is the order of the fields, which the restore reads one after another; a way that is not there
 * is `undefined`.
 */
export interface AuthLadder {
    readonly token: AccessToken | undefined;
    readonly credentials: Provider | undefined;
    readonly refresh: boolean;
}

/** A call a restore makes, which must succeed before the calls that waited are released. */
export interface RestoreCall {
    readonly method: "attach" | "use" | "let";
    readonly params?: ReadonlyArray<unknown>;
    readonly session?: SessionId;
}

/** What a restore of one session does: its calls, then its authentication. */
export interface RestorePlan {
    readonly session: SessionKey;
    readonly calls: ReadonlyArray<RestoreCall>;
    readonly auth: AuthLadder;
}

/** How a restore authenticated a session, or that it could not. */
export type Authentication = "token" | "credentials" | "refresh" | "unauthenticated";

interface Entry {
    namespace: Namespace | undefined;
    database: Database | undefined;
    readonly variables: Map<string, unknown>;
    access: AccessToken | undefined;
    refresh: RefreshToken | undefined;
    provider: Provider | undefined;
    /**
     * Whether the caller's own `signin`, `signup`, `authenticate` or `refresh` was written on this
     * session since its provider was handed over: from then on it is the caller's identity, and the
     * provider is never used to restore it (2.2.2's `authOverriden`, `controller/index.ts:343-390`,
     * `:1244`). As in 2.2.2, `invalidate` and `reset` do not clear it; `provide` does.
     */
    own: boolean;
}

/**
 * 2.2.2's `expiryMargin` and `invalidateOnExpiry` as a restore reads them (`controller/index.ts`
 * of 2.2.2, `:1200-1227`): a token is reused only when it does not expire within the margin, and
 * with `invalidate` a restore authenticates the session by no way at all.
 */
export interface RestoreRenewal {
    /** In seconds. */
    readonly margin: number;
    readonly invalidate: boolean;
}

/** Whether a token is still worth giving the server at `nowMillis`, by `margin` seconds. */
const reusable = (access: AccessToken, nowMillis: number, margin: number): boolean => {
    const exp = expiryOf(access);
    if (exp === undefined) return false;
    const remaining = Math.max(exp - Math.floor(nowMillis / 1000), 0);
    return remaining > renewalDelay(remaining, margin);
};

export interface Ledger {
    /** A call went through the transport and ended so. */
    readonly observe: (call: Observed, delivered: Delivered) => void;
    /** What a session holds now, or nothing for a session the transport does not know. */
    readonly view: (session: SessionKey) => SessionView | undefined;
    /** Every session, the connection's own first, then the others in the order they attached. */
    readonly sessions: () => ReadonlyArray<SessionKey>;
    /**
     * Sets, or with `undefined` removes, the credentials provider of a session. Setting one says
     * the session is now the provider's: the client hands it over after its own sign-in with the
     * provider succeeded, so that sign-in does not make the session the caller's.
     */
    readonly provide: (session: SessionKey, provider: Provider | undefined) => void;
    /**
     * The credentials provider of a session, when it has one and the caller has not authenticated
     * the session itself since it was handed over.
     */
    readonly providerOf: (session: SessionKey) => Provider | undefined;
    /** What restoring a session does at `nowMillis`, by the client's renewal options. */
    readonly plan: (
        session: SessionKey,
        nowMillis: number,
        renewal?: RestoreRenewal,
    ) => RestorePlan | undefined;
    /** Takes the refresh token out to be sent: once, whatever the outcome. */
    readonly spend: (session: SessionKey) => Spent | undefined;
    /** A restore authenticated the session with these tokens. */
    readonly authenticated: (session: SessionKey, tokens: Tokens) => void;
    /** A restore found no way to authenticate the session: its tokens are dropped. */
    readonly unauthenticated: (session: SessionKey) => void;
    /**
     * The server refused a restore call: what it restored is no longer planned. A refused `let`
     * drops the variable, a refused `use` the selection, a refused `attach` the session.
     */
    readonly refusedRestore: (call: RestoreCall) => void;
}

const entry = (): Entry => ({
    namespace: undefined,
    database: undefined,
    variables: new Map(),
    access: undefined,
    refresh: undefined,
    provider: undefined,
    own: false,
});

const isFields = (value: unknown): value is Readonly<Record<string, unknown>> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
    typeof value === "string" ? value : undefined;

/**
 * The tokens of a sign-in, a sign-up or a refresh. A server of 2.x answers the access token as
 * text; a later one answers `{ access, refresh }` (`engine/rpc.ts:607-620`). Anything else holds
 * no token the transport can keep.
 */
export const tokensOf = (value: unknown): Tokens | undefined => {
    const plain = text(value);
    if (plain !== undefined)
        return { access: AccessToken(Redacted.make(plain)), refresh: undefined };
    if (!isFields(value)) return undefined;
    const access = text(value.access) ?? text(value.token);
    if (access === undefined) return undefined;
    const refresh = text(value.refresh);
    return {
        access: AccessToken(Redacted.make(access)),
        refresh: refresh === undefined ? undefined : RefreshToken(Redacted.make(refresh)),
    };
};

/**
 * The parameter of a `signin` for credentials (`internal/build-rpc-auth.ts` of 2.2.2): a bearer
 * key by access method, a record user by access method, with the method's variables, or a system
 * user by name and password, through an access method when one is named. The password and the
 * key are exposed here, into the request, and nowhere else.
 */
export const signinParams = (credentials: Credentials): Readonly<Record<string, unknown>> => {
    if ("key" in credentials) {
        const params: Record<string, unknown> = {
            ac: credentials.access,
            key: Redacted.value(credentials.key),
        };
        if (credentials.namespace !== undefined) params.ns = credentials.namespace;
        if (credentials.database !== undefined) params.db = credentials.database;
        return params;
    }
    if ("variables" in credentials) {
        return {
            ...credentials.variables,
            ac: credentials.access,
            ns: credentials.namespace,
            db: credentials.database,
        };
    }
    const params: Record<string, unknown> = {
        user: credentials.username,
        pass: Redacted.value(credentials.password),
    };
    if (credentials.access !== undefined) params.ac = credentials.access;
    if (credentials.namespace !== undefined) params.ns = credentials.namespace;
    if (credentials.database !== undefined) params.db = credentials.database;
    return params;
};

/** The parameter of a `refresh`: the pair of tokens, exposed into the request. */
export const refreshParams = (spent: Spent): Readonly<Record<string, unknown>> => ({
    access: Redacted.value(spent.access),
    refresh: Redacted.value(spent.refresh),
});

/** The parameter of an `authenticate`: the token, exposed into the request. */
export const authenticateParams = (token: AccessToken): ReadonlyArray<unknown> => [
    Redacted.value(token),
];

/** A name for a namespace or a database from a call: text, `null` to clear, else unchanged. */
const selection = <A>(
    value: unknown,
    make: (name: string) => A,
    current: A | undefined,
): A | undefined => {
    if (value === null) return undefined;
    const name = text(value);
    return name === undefined ? current : make(name);
};

/**
 * The calls by which a caller authenticates a session as someone of its own choosing. A call the
 * ledger is told of is the caller's: a restore's and a renewal's own calls are not observed.
 */
export const callerAuthenticates = (method: RpcMethod): boolean =>
    method === "signin" || method === "signup" || method === "authenticate" || method === "refresh";

/** The provider a restore may use: none once the caller authenticated the session itself. */
const providerOf = (state: Entry): Provider | undefined => (state.own ? undefined : state.provider);

/**
 * How the ledger keeps a variable's value: a copy of it as the wire carries it, so a later change
 * of the caller's object, or of a value read back, does not change what a restore or a fork sends
 * (N16). A transport gives a round trip through its codec, which keeps the value classes.
 */
export type CopyValue = (value: unknown) => unknown;

/** A round trip through a codec: what the server would receive. */
export const copyThrough =
    (codec: ValueCodec<Uint8Array>): CopyValue =>
    (value) =>
        codec.decode<unknown>(codec.encode(value));

/**
 * A new ledger. `changed` is called after each change of what it holds, so that a watcher of a
 * session's view reads it again (ruling 4: the `auth` and `using` views). Plain synchronous code
 * that does not throw.
 */
export const makeLedger = (copy: CopyValue, changed: () => void = () => undefined): Ledger => {
    /** The connection's own session is the key `undefined`; it always exists. */
    const entries = new Map<SessionKey, Entry>([[undefined, entry()]]);

    const clearAuth = (state: Entry): void => {
        state.access = undefined;
        state.refresh = undefined;
    };

    const keep = (state: Entry, tokens: Tokens | undefined): void => {
        if (tokens === undefined) return;
        state.access = tokens.access;
        state.refresh = tokens.refresh;
    };

    const observe = (call: Observed, delivered: Delivered): void => {
        if (call.method === "attach") {
            if (delivered.kind === "answered" && call.session !== undefined) {
                entries.set(call.session, entries.get(call.session) ?? entry());
            }
            return;
        }
        const state = entries.get(call.session);
        if (state === undefined) return;
        if (delivered.kind !== "refused" && callerAuthenticates(call.method)) state.own = true;
        // A sign-in, a sign-up or an `authenticate` written with no answer may have changed who
        // the session is: no identity is kept after it, so neither a restore nor a fork nor a
        // `revoke` uses the earlier one (the client's rule, now the ledger's: N03).
        if (
            delivered.kind === "unknown" &&
            call.method !== "refresh" &&
            callerAuthenticates(call.method)
        ) {
            clearAuth(state);
            return;
        }
        if (call.method === "refresh") {
            // Sent or maybe sent: the refresh token it carried may be spent either way.
            if (delivered.kind !== "refused") state.refresh = undefined;
            if (delivered.kind === "answered") keep(state, tokensOf(delivered.value));
            return;
        }
        if (delivered.kind === "refused") return;
        const params = call.params ?? [];
        switch (call.method) {
            case "detach":
                if (call.session !== undefined) entries.delete(call.session);
                return;
            case "use": {
                // A server of 3.x answers what it selected, its defaults included; one of 2.x
                // answers nothing, and then what was asked is what is selected.
                const chosen =
                    delivered.kind === "answered" && isFields(delivered.value)
                        ? delivered.value
                        : undefined;
                state.namespace = selection(
                    chosen?.namespace ?? params[0],
                    Namespace,
                    state.namespace,
                );
                state.database = selection(chosen?.database ?? params[1], Database, state.database);
                return;
            }
            case "let": {
                const name = text(params[0]);
                // The call was written, so its value encodes: the copy is what was sent.
                if (name !== undefined) state.variables.set(name, copy(params[1]));
                return;
            }
            case "unset": {
                const name = text(params[0]);
                if (name !== undefined) state.variables.delete(name);
                return;
            }
            case "signin":
            case "signup":
                // An answer whose outcome is unknown leaves the tokens the session had: they are
                // what the restore can still use. The credentials are never kept, so neither is
                // sent again.
                if (delivered.kind === "answered") keep(state, tokensOf(delivered.value));
                return;
            case "authenticate": {
                if (delivered.kind !== "answered") return;
                const token = text(params[0]);
                // Another access identity: the previous refresh token belongs to the one it
                // replaced, so a restore or a revoke never pairs it with the new token.
                if (token !== undefined) keep(state, tokensOf(token));
                return;
            }
            case "invalidate":
                clearAuth(state);
                return;
            case "reset":
                state.namespace = undefined;
                state.database = undefined;
                state.variables.clear();
                clearAuth(state);
                return;
            case "revoke": {
                const revoked = isFields(params[0]) ? text(params[0].refresh) : undefined;
                if (
                    delivered.kind === "answered" &&
                    revoked !== undefined &&
                    state.refresh !== undefined &&
                    Redacted.value(state.refresh) === revoked
                ) {
                    state.refresh = undefined;
                }
                return;
            }
        }
    };

    const view = (session: SessionKey): SessionView | undefined => {
        const state = entries.get(session);
        if (state === undefined) return undefined;
        return {
            namespace: state.namespace,
            database: state.database,
            variables: Object.fromEntries(
                [...state.variables].map(([name, value]) => [name, copy(value)]),
            ),
            access: state.access,
            refresh: state.refresh,
            own: state.own,
            provider: providerOf(state),
        };
    };

    const plan = (
        session: SessionKey,
        nowMillis: number,
        renewal: RestoreRenewal = { margin: EXPIRY_MARGIN, invalidate: false },
    ): RestorePlan | undefined => {
        const state = entries.get(session);
        if (state === undefined) return undefined;
        const calls: Array<RestoreCall> = [];
        // The session must exist on the server before anything is set in it.
        if (session !== undefined) calls.push({ method: "attach", session });
        if (state.namespace !== undefined || state.database !== undefined) {
            calls.push({
                method: "use",
                params: [state.namespace, state.database],
                ...(session === undefined ? {} : { session }),
            });
        }
        for (const [name, value] of state.variables) {
            calls.push({
                method: "let",
                params: [name, copy(value)],
                ...(session === undefined ? {} : { session }),
            });
        }
        const access = state.access;
        return {
            session,
            calls,
            // With `invalidateOnExpiry`, 2.2.2 invalidated the session rather than renew it.
            auth: renewal.invalidate
                ? { token: undefined, credentials: undefined, refresh: false }
                : {
                      token:
                          access !== undefined && reusable(access, nowMillis, renewal.margin)
                              ? access
                              : undefined,
                      credentials: providerOf(state),
                      refresh: access !== undefined && state.refresh !== undefined,
                  },
        };
    };

    const spend = (session: SessionKey): Spent | undefined => {
        const state = entries.get(session);
        if (state?.access === undefined || state.refresh === undefined) return undefined;
        const spent = new SpentRecord(state.access, state.refresh);
        state.refresh = undefined;
        return spent;
    };

    /** The ledger's operations, each followed by `changed`. */
    const told =
        <P extends ReadonlyArray<unknown>, A>(operation: (...args: P) => A) =>
        (...args: P): A => {
            const result = operation(...args);
            changed();
            return result;
        };

    return {
        observe: told(observe),
        view,
        sessions: () => [...entries.keys()],
        provide: told((session: SessionKey, provider: Provider | undefined) => {
            const state = entries.get(session);
            if (state === undefined) return;
            state.provider = provider;
            state.own = false;
        }),
        providerOf: (session) => {
            const state = entries.get(session);
            return state === undefined ? undefined : providerOf(state);
        },
        plan,
        // Not a change a watcher is told of: a refresh in flight is no outcome. What it ends in,
        // `authenticated` or `unauthenticated`, is.
        spend,
        authenticated: told((session: SessionKey, tokens: Tokens) => {
            const state = entries.get(session);
            if (state !== undefined) keep(state, tokens);
        }),
        unauthenticated: told((session: SessionKey) => {
            const state = entries.get(session);
            if (state !== undefined) clearAuth(state);
        }),
        refusedRestore: told((call: RestoreCall) => {
            const state = entries.get(call.session);
            if (state === undefined) return;
            switch (call.method) {
                case "attach":
                    if (call.session !== undefined) entries.delete(call.session);
                    return;
                case "use":
                    state.namespace = undefined;
                    state.database = undefined;
                    return;
                case "let": {
                    const name = text(call.params?.[0]);
                    if (name !== undefined) state.variables.delete(name);
                    return;
                }
            }
        }),
    };
};

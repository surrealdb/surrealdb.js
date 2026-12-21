/**
 * The client: the service, its layers and its configuration.
 *
 * `Surreal.layer` builds the client over any transport in the context. `layerWebSocket` and
 * `layerHttp` build the transport lane's `WebSocketTransport.layer` or `HttpTransport.layer` and
 * the client over it in one layer. The transport restores every session after a reconnect from
 * what it learned of the calls it carried (decision 24); the client hands it each session's
 * credentials provider, and selects, sets and authenticates each session once when it is made. Starting follows decision 23: by
 * default the layer is built once the first connection is ready and the configuration's session
 * is selected and authenticated; a failure the server or the credentials will not mend fails the
 * layer at once. A failure of a call made while starting, after the server was reached, fails it
 * with `SurrealConnectError`, whose `cause` is that call's error.
 */
import * as Clock from "effect/Clock";
import type * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { Database, Namespace } from "./Brand.ts";
import * as Capability from "./Capability.ts";
import {
    type CallFailure,
    type ServerFeature,
    type SessionFailure,
    type StartupFailure,
    SurrealConnectError,
    SurrealConnectionUnavailableError,
    SurrealProtocolError,
    SurrealTimeoutError,
    SurrealUnsupportedFeatureError,
    SurrealUsageError,
} from "./errors.ts";
import {
    type Renewable,
    type RenewalCause,
    type RenewalOptions,
    renewing,
} from "./internal/renewal.ts";
import { partsOn } from "./parts.ts";
import { CurrentRequestTimeout, limitOf, withRequestTimeout } from "./RequestTimeout.ts";
import { admitted, type Route, type StartWait, sameConnection, send } from "./Route.ts";
import {
    Auth,
    type Credentials,
    type NewSession,
    type RestoreFailure,
    renewalSignIn,
    restore,
    type Session,
    type SessionOptions,
    type SessionStart,
    type SessionState,
    session,
    startOf,
    stateOf,
} from "./Session.ts";
import { type Transfer, transferOn } from "./Transfer.ts";
import { operation } from "./telemetry.ts";
import { type HttpOptions, HttpTransport } from "./transport/Http.ts";
import {
    type Call,
    type ConnectionStatus,
    type ReadyFailure,
    type RequestFailure,
    type Restored,
    type Subscribable,
    SurrealTransport,
    type TransportShape,
} from "./transport/Transport.ts";
import {
    type ReconnectSchedule,
    type WebSocketOptions,
    WebSocketTransport,
} from "./transport/WebSocket.ts";
import {
    type HttpUrl,
    httpEndpoint,
    isHttpUrl,
    isWebSocketUrl,
    type WebSocketUrl,
    webSocketEndpoint,
} from "./Url.ts";

/**
 * The connection's read-only status view. `restored` holds the transport's report of the last
 * restore of each session, latest first: a session left unauthenticated says so, with what
 * refused it or why its provider failed in `refusals`, and `dropped` holds the restore calls the
 * server refused. It is empty until a reconnect restored a session.
 */
export interface StatusView extends Subscribable<ConnectionStatus> {
    readonly restored: Subscribable<ReadonlyArray<Restored>>;
    /**
     * The last failure of an attempt to connect, to read and to watch: 2.2.2's `error` event for
     * a socket that could not be made ready (ruling 4). `undefined` until an attempt failed, and
     * over a transport that makes no connection to lose. Nothing to write (decision 35).
     */
    readonly failure: Subscribable<ReadyFailure | undefined>;
    /**
     * The last renewal of a session's authentication before its token expired that failed, to
     * read and to watch: 2.2.2's `error` event for a renewal (ruling 4). Published when the
     * renewal first failed, and again when the session was invalidated for it. `undefined` until
     * one failed. Nothing to write (decision 35).
     */
    readonly renewal: Subscribable<RenewalFailure | undefined>;
}

/** A renewal before expiry that failed: the session, `undefined` for the connection's own, and why. */
export interface RenewalFailure {
    readonly session: SessionState["id"];
    readonly cause: RenewalCause;
}

export interface Connection extends Session, Transfer {
    /** A second session on the same connection. Leaving the scope detaches it. */
    readonly newSession: (
        options?: SessionOptions,
    ) => Effect.Effect<Session, SessionFailure, Scope.Scope | Capability.Sessions>;
    /**
     * The connection's state, to read and to watch, and in `restored` what the last restore of
     * each session did after a reconnect (decision 24, as ruled on F12).
     */
    readonly status: StatusView;
    readonly version: Effect.Effect<string, CallFailure>;
    readonly health: Effect.Effect<void, CallFailure>;
    /**
     * Whether this server's version can do `feature`, by the gates of 2.2.2. What a transport
     * cannot do is not here: it is a capability its layer does not provide (decision 30).
     */
    readonly supports: (feature: ServerFeature) => boolean;
    /**
     * How the start of the connection's own session ended: its namespace and database selected,
     * its variables set and its sign-in done (decision 23). Starting `connected`, the layer was
     * built only once it had succeeded, so this succeeds at once. Starting `background`, it waits
     * for the start to end and fails as the layer would have; the failure is also logged.
     */
    readonly startup: Effect.Effect<void, StartupFailure>;
}

export interface SurrealConfig extends SessionOptions {
    /**
     * How long to wait between reconnect attempts, and when to give up: the WebSocket
     * transport's schedule, whose input is the last attempt's failure, or `undefined`.
     */
    readonly reconnect?: ReconnectSchedule;
    /**
     * Covers the wait for a connection, and for a background start, as well as the request. Over
     * a transport that applies no timeout of its own, the client applies it to every call: a call
     * that runs out of time while it waits for the start fails with `SurrealTimeoutError` with
     * `sent: false`, and one the transport had with `sent: true`, since whether it reached the
     * server is not known.
     */
    readonly requestTimeout?: Duration.Input;
    /**
     * `connected` (the default): the layer is built once the first connection is ready, and fails
     * if that cannot be done. `background`: the layer is built at once and calls wait for the
     * start, within the request timeout. When the start fails, every call fails from then on with
     * `SurrealConnectionUnavailableError` of reason `startup-failed`, whose `cause` is the error
     * the layer would have failed with; nothing more is sent, and `status` shows `closed`.
     */
    readonly startup?: "connected" | "background";
    /**
     * How long before a session's access token expires it is authenticated again: with its
     * credentials provider, else its refresh token, else it is invalidated. 2.2.2's
     * `expiryMargin`, 60 seconds by default; a token that lives less than twice the margin is
     * renewed at its expiry. A token whose expiry cannot be read is not renewed.
     */
    readonly expiryMargin?: Duration.Input;
    /** Invalidate a session when its access token is about to expire, rather than renew it. */
    readonly invalidateOnExpiry?: boolean;
}

/**
 * What the WebSocket transport takes beyond the client's configuration: how a socket is made,
 * the codecs, the heartbeat, the limit on a call of the handshake, the version check and how far
 * a reader of a streamed query may fall behind. 2.2.2's `websocketImpl`, `pingInterval`,
 * `pongTimeout` and `versionCheck` are among them.
 */
export type WebSocketTransportOptions = Omit<
    WebSocketOptions,
    "reconnect" | "requestTimeout" | "expiryMargin" | "invalidateOnExpiry"
>;

/** `layerWebSocket`'s configuration: the client's, and the transport's own. */
export interface WebSocketConfig extends SurrealConfig {
    readonly transport?: WebSocketTransportOptions;
}

/** What the HTTP transport takes beyond the client's configuration: `fetch`, codecs, version check. */
export type HttpTransportOptions = Omit<HttpOptions, "reconnect" | "requestTimeout">;

/** HTTP has no connection to lose, so it has no reconnect schedule. */
export interface HttpConfig extends Omit<SurrealConfig, "reconnect"> {
    readonly reconnect?: never;
    readonly transport?: HttpTransportOptions;
}

/**
 * `layer`'s configuration. The transport is built elsewhere, with its own reconnect schedule, so
 * the client takes none: a schedule given here would never be read.
 */
export interface LayerConfig extends Omit<SurrealConfig, "reconnect"> {
    readonly reconnect?: never;
}

/**
 * A system user that `layerConfig` signs in as: its name and its password, `Redacted`, which
 * `Config.Redacted` reads; and, for a user of a namespace or a database, or one that signs in
 * through an access method, where it is defined, as `signin` takes them.
 */
export type ConfigUser = Extract<Credentials, { readonly username: string }>;

/**
 * What `layerConfig` reads from Effect `Config`: the server's address, whose scheme picks the
 * transport; the namespace and the database to select; and the system user to sign in as,
 * through a credentials provider, so that a session is signed in again as it after a reconnect
 * and before its token expires.
 *
 * `Url` is the address's type, and decides the layer's capabilities: a `Config<WebSocketUrl>`
 * gives the WebSocket's, a `Config<HttpUrl>` HTTP's, and a `Config<string>` what both have.
 */
export interface ConnectionConfig<Url extends string = string> {
    readonly url: Url;
    readonly namespace?: Namespace;
    readonly database?: Database;
    readonly user?: ConfigUser;
}

/**
 * What `layerConfig` takes beside what it reads: the configuration both transports take, and what
 * only one takes, used when the address is that transport's. A reconnect schedule means nothing
 * over HTTP (decision 34), so it is the WebSocket's alone.
 */
export interface ConfigLayerOptions
    extends Omit<SurrealConfig, "namespace" | "database" | "auth" | "reconnect"> {
    /** The WebSocket's reconnect schedule and its transport's options, for a `ws` address. */
    readonly webSocket?: Pick<WebSocketConfig, "reconnect" | "transport">;
    /** The HTTP transport's options, for an `http` address. */
    readonly http?: Pick<HttpConfig, "transport">;
}

/**
 * A value read from Effect `Config`: the whole from one `Config`, or each field from its own,
 * one level deep. A field that may be absent takes a `Config` that may give `undefined`, so a
 * system user is read whole, with `Config.all` over its name and its `Config.Redacted` password.
 */
export type ConfigOf<A> =
    | Config.Config<A>
    | { readonly [Field in keyof A]: Config.Config<A[Field]> };

/** What starting a layer of `layerConfig` can fail with: a start's failure, or a `Config`'s. */
export type ConfigLayerFailure = StartupFailure | Config.ConfigError;

/** The layers of the client. `Surreal` has them as static members. */
export interface SurrealLayers {
    /** The client over any transport. Merge the transport's layer to keep its capabilities. */
    readonly layer: (
        config?: LayerConfig,
    ) => Layer.Layer<Surreal, StartupFailure, SurrealTransport>;
    /** Transport and client in one layer, with the four capabilities. */
    readonly layerWebSocket: (
        url: WebSocketUrl,
        config?: WebSocketConfig,
    ) => Layer.Layer<Surreal | Capability.All, StartupFailure>;
    /** Transport and client in one layer. HTTP has the endpoints, and none of the four others. */
    readonly layerHttp: (
        url: HttpUrl,
        config?: HttpConfig,
    ) => Layer.Layer<Surreal | Capability.Endpoints | Capability.Transfer, StartupFailure>;
    /**
     * `layerWebSocket` or `layerHttp`, by the scheme of an address read from Effect `Config`,
     * with the namespace, database and system user read beside it (`ConnectionConfig`). An address
     * of neither scheme fails the layer with `SurrealConnectError`, as one that cannot be read
     * does; a `Config` that cannot be read fails it with its `ConfigError`.
     *
     * The address's type decides the capabilities: a `Config<WebSocketUrl>` gives the four of
     * the WebSocket, a `Config<HttpUrl>` HTTP's, and a `Config<string>` the two both have.
     */
    readonly layerConfig: {
        (
            config: ConfigOf<ConnectionConfig<WebSocketUrl>>,
            options?: ConfigLayerOptions,
        ): Layer.Layer<Surreal | Capability.All, ConfigLayerFailure>;
        (
            config: ConfigOf<ConnectionConfig<HttpUrl>>,
            options?: ConfigLayerOptions,
        ): Layer.Layer<Surreal | Capability.Endpoints | Capability.Transfer, ConfigLayerFailure>;
        (
            config: ConfigOf<ConnectionConfig>,
            options?: ConfigLayerOptions,
        ): Layer.Layer<Surreal | Capability.Endpoints | Capability.Transfer, ConfigLayerFailure>;
    };
}

// ---------------------------------------------------------------------------------------------
// The implementation
// ---------------------------------------------------------------------------------------------

/**
 * A route on a transport. A session that was detached admits nothing. `started` is what a call
 * waits on before it is sent when the client starts in the background: the start of the
 * connection's own session (`StartWait`).
 *
 * `admit` waits for the start too, and fails as the wait does after a failed start, so that a
 * part of `Transaction.ts` or `Live.ts` that sends through a capability, not the transport's
 * `request`, sends nothing either (decision 23, F03). A call of `send` and a streamed query wait
 * on `started` first, so `admit` then finds the start ended.
 */
const routeOf = (
    transport: TransportShape,
    state: SessionState,
    requestTimeout: Duration.Input | undefined,
    started?: StartWait,
): Route => {
    const open = Effect.suspend(() =>
        state.closed
            ? Effect.fail(new SurrealUsageError({ reason: "session-closed" }))
            : Effect.void,
    );
    return {
        transport,
        session: state.id,
        transaction: undefined,
        admit: started === undefined ? open : Effect.andThen(started, open),
        recheck: () =>
            state.closed ? new SurrealUsageError({ reason: "session-closed" }) : undefined,
        ...(started === undefined ? {} : { started }),
        ...(requestTimeout === undefined ? {} : { requestTimeout }),
        ...(started === undefined || requestTimeout === undefined
            ? {}
            : { limit: Duration.millis(Duration.toMillis(requestTimeout)) }),
    };
};

/** Hands a session's credentials provider to a transport that restores sessions, or takes it. */
const provide = (
    transport: TransportShape,
    session: SessionState["id"],
    provider: SessionStart["provider"],
) => (transport.credentials === undefined ? Effect.void : transport.credentials(session, provider));

/** The calls a session needs to restore it on a transport, as `request`s. */
const requestOn =
    (transport: TransportShape) =>
    (
        method: "attach" | "use" | "let" | "authenticate" | "signin",
        params: ReadonlyArray<unknown>,
        session: SessionState["id"],
    ) =>
        transport.request({ method, params, ...(session === undefined ? {} : { session }) });

/** What a failure while starting is, as the layer reports it. */
const startupOf = (error: RestoreFailure<RequestFailure> | SurrealConnectError): StartupFailure => {
    switch (error._tag) {
        case "SurrealConnectError":
        case "SurrealAuthenticationError":
        case "SurrealAuthResolverError":
            return error;
    }
    // The server was reached, and a call of the start failed: the client did not connect.
    return new SurrealConnectError({ attempts: 1, cause: error });
};

/**
 * The client's own sessions, by id, so that a report of a restore that the server refused to
 * attach reaches the session it names. It holds no state of a session but whether it is closed
 * (N03). A session is in it from when it is made until it is detached.
 */
type Sessions = Map<SessionState["id"], SessionState>;

/**
 * Reads the transport's reports of each session restored after a reconnect (decision 24), for as
 * long as the client's scope is open, and keeps them for `status.restored`. A session left
 * unauthenticated is logged with what refused it. A session whose `attach` the server refused is
 * gone from the server, and the transport no longer restores it: it is closed, so that its calls
 * are refused from then on (B-R08). What a session is after a restore, its tokens included, the
 * transport holds, and the client reads it there (N03): nothing is copied here.
 *
 * It is started once the client's own start has ended, never before: the transport reports the
 * first socket's handshake too, which ran before the start authenticated anything, and a report
 * of it would let go of the token the start is about to use. A stream of the transport's reports
 * holds only what was published after it was subscribed to, so the reader runs at once.
 */
const readRestores = (
    transport: TransportShape,
    sessions: Sessions,
    held: Effect.Effect<ReadonlyArray<Restored>>,
    keep: (reports: ReadonlyArray<Restored>) => Effect.Effect<void>,
) =>
    transport.restores === undefined
        ? Effect.void
        : Effect.forkScoped(
              Stream.runForEach(transport.restores, (restored) =>
                  Effect.gen(function* () {
                      // This fiber is the one writer of the reports, so a read then a write
                      // loses nothing.
                      const kept = yield* held;
                      yield* keep(
                          Object.freeze([
                              restored,
                              ...kept.filter((report) => report.session !== restored.session),
                          ]),
                      );
                      const state = sessions.get(restored.session);
                      if (
                          state !== undefined &&
                          restored.dropped?.some((each) => each.method === "attach") === true
                      ) {
                          state.closed = true;
                          sessions.delete(restored.session);
                          yield* Effect.logWarning(
                              "surrealdb: the server refused to restore a session, which is closed",
                              restored,
                          );
                          return;
                      }
                      if (restored.authentication !== "unauthenticated") return;
                      yield* Effect.logWarning(
                          "surrealdb: a session was restored unauthenticated after a reconnect",
                          restored,
                      );
                  }),
              ),
              // Subscribed before the client is handed out, so that a report published at once
              // after the start is not lost.
              { startImmediately: true },
          );

/**
 * A transport with its own deadline can withdraw a queued attach and knows
 * whether it wrote it. Otherwise the client owns the deadline and a late
 * success, even if the caller abandoned the wait before the deadline.
 */
const attachWithin = (
    granted: Capability.Sessions["Service"],
    configured: Duration.Input | undefined,
    scope: Scope.Scope,
    wait: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E>,
) =>
    Effect.gen(function* () {
        const limit = yield* limitOf(configured);
        if (limit === undefined) return yield* wait(granted.attach);
        if (granted.attachWithTimeout) return yield* wait(granted.attachWithTimeout(limit));

        const attaching = yield* Effect.forkIn(granted.attach, scope);
        const releaseLate = Effect.forkIn(
            Effect.flatMap(Fiber.await(attaching), (exit) =>
                Exit.isSuccess(exit)
                    ? Effect.ignore(Effect.timeout(granted.detach(exit.value), "5 seconds"))
                    : Effect.void,
            ),
            scope,
        );
        const ended = yield* Effect.onInterrupt(
            wait(Effect.timeoutOption(Fiber.join(attaching), limit)),
            () => releaseLate,
        );
        if (Option.isSome(ended)) return ended.value;
        yield* releaseLate;
        return yield* new SurrealTimeoutError({ sent: true });
    });

/** What the renewal before expiry needs of a session (`internal/renewal.ts`). */
const renewableOf = (
    transport: TransportShape,
    route: Route,
    state: SessionState,
    made: Session,
    reported: SubscriptionRef.SubscriptionRef<RenewalFailure | undefined>,
): Renewable => ({
    session: made,
    renewal: renewalSignIn(route, state),
    view: transport.session(state.id),
    report: (cause) => SubscriptionRef.set(reported, Object.freeze({ session: state.id, cause })),
    handOver: (provider) => provide(transport, state.id, provider),
});

/** The client on a transport. */
const connectionOf = (
    transport: TransportShape,
    root: SessionState,
    sessions: Sessions,
    started: StartWait | undefined,
    startup: Effect.Effect<void, StartupFailure>,
    status: StatusView,
    requestTimeout: Duration.Input | undefined,
    clientScope: Scope.Scope,
    renewal: RenewalOptions,
    reported: SubscriptionRef.SubscriptionRef<RenewalFailure | undefined>,
): Connection => {
    const rootRoute = routeOf(transport, root, requestTimeout, started);

    const newSession: NewSession = operation("newSession")(function* (options?: SessionOptions) {
        const granted = yield* Capability.Sessions;
        if (!sameConnection(rootRoute, granted)) {
            return yield* new SurrealUsageError({ reason: "other-connection" });
        }
        // Nothing is attached before the client's start ended, or after it failed; and the
        // server's version is known only once the start ended, so it is asked after.
        yield* admitted(rootRoute);
        if (!transport.supports("sessions")) {
            const version = yield* Effect.orElseSucceed(versionOf, () => "unknown");
            return yield* new SurrealUnsupportedFeatureError({ feature: "sessions", version });
        }
        // The wait can be interrupted. Between receiving the id and installing its
        // finalizer, no interruption may leave the new session without an owner.
        const { id, state } = yield* Effect.uninterruptibleMask((wait) =>
            Effect.gen(function* () {
                const id = yield* attachWithin(granted, requestTimeout, clientScope, wait);
                const state = stateOf(id);
                sessions.set(id, state);
                yield* Effect.addFinalizer(() =>
                    Effect.suspend(() => {
                        state.closed = true;
                        sessions.delete(id);
                        return Effect.andThen(
                            provide(transport, id, undefined),
                            Effect.ignore(Effect.timeout(granted.detach(id), "5 seconds")),
                        );
                    }),
                );
                return { id, state };
            }),
        );
        const start = startOf(transport.copy, id, options);
        const route = routeOf(transport, state, requestTimeout);
        // Attached already: select, set and authenticate it as a restore would.
        yield* restore(start, (method, params) => send(route, method, params), true);
        // The provider is the transport's once this sign-in with it succeeded, and not before:
        // the first sign-in is the client's alone (decision 24).
        yield* provide(transport, id, start.provider);
        const made = session(route, state, partsOn(route), newSession);
        yield* renewing(renewableOf(transport, route, state, made, reported), renewal);
        return made;
    });

    const versionOf = Effect.flatMap(send(rootRoute, "version"), (answer) =>
        typeof answer === "string"
            ? Effect.succeed(answer)
            : Effect.fail(new SurrealProtocolError({ reason: "unexpected-answer", cause: answer })),
    );
    const version = operation("version")(function* () {
        return yield* versionOf;
    });
    // 2.2.2 asks the server's `/health` endpoint, with no credential, over WebSocket and HTTP, and
    // an engine with `ping` (decision 8, as ruled on F26). The endpoint is not a call of the
    // connection: it waits for no socket and no start, as in 2.2.2.
    const health = operation("health")(function* () {
        if (transport.health !== undefined) return yield* transport.health;
        yield* send(rootRoute, "ping");
    });

    const connection: Connection = {
        ...session(rootRoute, root, partsOn(rootRoute), newSession),
        newSession,
        status,
        version: version(),
        health: health(),
        ...transferOn(rootRoute),
        startup,
        supports: (feature) => transport.supports(feature),
    };
    return Object.freeze(connection);
};

/**
 * The transport as the client's sessions use it. Every call waits for the client's start when it
 * starts in the background, and fails at once after a failed start, so that nothing is sent
 * unauthenticated (decision 23). `limit` is the request timeout for a transport that applies none
 * of its own: one deadline over the wait and the request (decision 19). A call that runs out of
 * time while it waits for the start fails as not sent; what is left of the deadline goes to the
 * transport as the call's `timeout`, and the transport says whether it was sent. Nothing else of the transport changes, its
 * identity included, so the capabilities it granted are still its own.
 */
const clientTransport = (
    transport: TransportShape,
    gate: StartWait | undefined,
    configured: Duration.Input | undefined,
): TransportShape => {
    if (gate === undefined && configured === undefined) return transport;
    const request = (call: Call) =>
        Effect.gen(function* () {
            // A limit of `withRequestTimeout` replaces the configured one (ruling 2 of the
            // second review); the call carries it already, from `send`.
            const limit = (yield* Effect.service(CurrentRequestTimeout)) ?? configured;
            if (limit === undefined) {
                if (gate !== undefined) yield* gate;
                return yield* transport.request(call);
            }
            // One deadline over the wait and the request (decision 19): what the wait for the
            // start left of it is the call's own, and the transport, which owns the write,
            // applies it and says whether the call was sent (ruling 12).
            const began = yield* Clock.currentTimeMillis;
            if (gate !== undefined) yield* gate;
            const waited = (yield* Clock.currentTimeMillis) - began;
            const left = Math.max(0, Duration.toMillis(limit) - waited);
            const own =
                call.timeout === undefined ? left : Math.min(left, Duration.toMillis(call.timeout));
            return yield* bounded(
                transport.request({ ...call, timeout: Duration.millis(own) }),
                Duration.millis(own),
            );
        });
    const health = transport.health;
    return Object.freeze({
        ...transport,
        request,
        ...(health === undefined || configured === undefined
            ? {}
            : {
                  health: Effect.flatMap(limitOf(configured), (limit) =>
                      bounded(health, Duration.millis(Duration.toMillis(limit ?? configured))),
                  ),
              }),
    });
};

/**
 * The client's own limit over a call it handed to the transport with its `timeout` : a
 * transport that applies the timeout answers first, and says itself whether the call was sent;
 * one that ignores it is stopped at the same deadline. The call was handed over, so it may have
 * been sent, and the timeout says `sent: true`. The call is started first, so that a transport's
 * own timer at the same deadline answers first and wins a tie.
 */
const bounded = <A, E>(
    call: Effect.Effect<A, E>,
    limit: Duration.Duration,
): Effect.Effect<A, E | SurrealTimeoutError<true>> =>
    Effect.raceFirst(
        call,
        Effect.andThen(Effect.sleep(limit), Effect.fail(new SurrealTimeoutError({ sent: true }))),
    );

/**
 * The connection's status as the client shows it: the transport's, and `closed` from when a
 * background start failed (decision 23), since no call is sent from then on. A value to read and
 * a stream to watch, and nothing to write (decision 35).
 */
const statusOf = (
    status: Subscribable<ConnectionStatus>,
    failed: () => boolean,
    ended: Effect.Effect<void, StartupFailure>,
): Subscribable<ConnectionStatus> => {
    const shown = (current: ConnectionStatus): ConnectionStatus => (failed() ? "closed" : current);
    const closed: ConnectionStatus = "closed";
    return Object.freeze({
        current: Effect.map(status.current, shown),
        changes: Stream.merge(
            Stream.map(status.changes, shown),
            Stream.unwrap(
                Effect.match(ended, {
                    onFailure: () => Stream.make(closed),
                    onSuccess: (): Stream.Stream<ConnectionStatus> => Stream.empty,
                }),
            ),
        ),
    });
};

/**
 * Builds the client on the transport in the context (decision 23). Starting `connected`, it
 * waits for the transport's first connection, then selects, sets and authenticates the
 * connection's own session, and a failure of either fails the layer. Starting `background`, the
 * layer is built at once and the session's start runs in the layer's scope; every call of the
 * session waits for it, within the request timeout, and fails after it when it failed.
 *
 * `timesRequests` says that the client applies the request timeout itself, over a transport that
 * applies none: `Surreal.layer`. The layers that build their transport give it the timeout, and
 * the client then applies it only to the wait for a background start.
 */
const startOn = (config: SurrealConfig, timesRequests: boolean) =>
    Effect.gen(function* () {
        const given = yield* SurrealTransport;
        // The client's own scope, the layer's: what a call leaves to end outlives the caller's.
        const clientScope = yield* Effect.scope;
        const limit = config.requestTimeout;
        const own = timesRequests ? limit : undefined;
        const root = stateOf(undefined);
        const sessions: Sessions = new Map([[undefined, root]]);
        const first = startOf(given.copy, undefined, config);
        const reports = yield* SubscriptionRef.make<ReadonlyArray<Restored>>(Object.freeze([]));
        // The last failure of an attempt to connect, read from the transport for as long as the
        // client's scope is open, from before the start, which may wait on that very attempt.
        const lastFailure = yield* SubscriptionRef.make<ReadyFailure | undefined>(undefined);
        if (given.failures !== undefined) {
            yield* Effect.forkScoped(
                Stream.runForEach(given.failures, (failure) =>
                    SubscriptionRef.set(lastFailure, failure),
                ),
                { startImmediately: true },
            );
        }
        const failure: Subscribable<ReadyFailure | undefined> = Object.freeze({
            current: SubscriptionRef.get(lastFailure),
            changes: SubscriptionRef.changes(lastFailure),
        });
        // The last renewal before expiry that failed, of any session of the client.
        const lastRenewal = yield* SubscriptionRef.make<RenewalFailure | undefined>(undefined);
        const renewal: Subscribable<RenewalFailure | undefined> = Object.freeze({
            current: SubscriptionRef.get(lastRenewal),
            changes: SubscriptionRef.changes(lastRenewal),
        });
        // The caller reads and watches the reports; it is given nothing it could write.
        const restored: Subscribable<ReadonlyArray<Restored>> = Object.freeze({
            current: SubscriptionRef.get(reports),
            changes: SubscriptionRef.changes(reports),
        });
        // The first sign-in is the client's: the provider is handed to the transport only once
        // the start signed in with it, so the first socket signs in once (decision 24). Only then
        // are the reports of later restores read. The start begins with the transport's
        // readiness, in either mode, so that a background start whose connection failed fails;
        // it answers nothing, not the reader's fiber.
        const start = Effect.andThen(
            given.ready === undefined ? Effect.void : given.ready,
            Effect.andThen(
                Effect.mapError(
                    restore(first, requestOn(clientTransport(given, undefined, own))),
                    startupOf,
                ),
                Effect.andThen(
                    provide(given, undefined, first.provider),
                    Effect.asVoid(
                        readRestores(given, sessions, SubscriptionRef.get(reports), (kept) =>
                            SubscriptionRef.set(reports, kept),
                        ),
                    ),
                ),
            ),
        );
        if (config.startup === "background") {
            const done = yield* Deferred.make<void, StartupFailure>();
            let failed = false;
            yield* Effect.forkScoped(
                Deferred.into(
                    Effect.tapError(start, (error) =>
                        Effect.andThen(
                            Effect.sync(() => {
                                failed = true;
                            }),
                            Effect.logError("surrealdb: the client did not start", error),
                        ),
                    ),
                    done,
                ),
            );
            const ended = Deferred.await(done);
            const waited = Effect.mapError(
                ended,
                (cause) =>
                    new SurrealConnectionUnavailableError({ reason: "startup-failed", cause }),
            );
            // The limit of `withRequestTimeout` around the call that waits, else the configured one.
            const gate: StartWait = Effect.flatMap(limitOf(limit), (within) =>
                within === undefined
                    ? waited
                    : Effect.timeoutOrElse(waited, {
                          duration: within,
                          orElse: () => Effect.fail(new SurrealTimeoutError({ sent: false })),
                      }),
            );
            const backgroundTransport = clientTransport(given, gate, own);
            const background = connectionOf(
                backgroundTransport,
                root,
                sessions,
                gate,
                ended,
                Object.freeze({
                    ...statusOf(given.status, () => failed, ended),
                    restored,
                    failure,
                    renewal,
                }),
                limit,
                clientScope,
                config,
                lastRenewal,
            );
            yield* renewing(
                renewableOf(
                    given,
                    routeOf(backgroundTransport, root, limit, gate),
                    root,
                    background,
                    lastRenewal,
                ),
                config,
            );
            return background;
        }
        yield* start;
        const connectedTransport = clientTransport(given, undefined, own);
        const connected = connectionOf(
            connectedTransport,
            root,
            sessions,
            undefined,
            Effect.void,
            Object.freeze({
                current: given.status.current,
                changes: given.status.changes,
                restored,
                failure,
                renewal,
            }),
            limit,
            clientScope,
            config,
            lastRenewal,
        );
        yield* renewing(
            renewableOf(
                given,
                routeOf(connectedTransport, root, limit),
                root,
                connected,
                lastRenewal,
            ),
            config,
        );
        return connected;
    });

const layerOf = (config: SurrealConfig, timesRequests: boolean) =>
    Layer.effect(Surreal, startOn(config, timesRequests));

const layer: SurrealLayers["layer"] = (config = {}) => layerOf(clientConfig(config), true);

/**
 * The client's own configuration, each field read by its name: a field given through a
 * getter, of a class or inherited, is read as one given as an own property, and nothing of the
 * caller's object is copied by rest or by spread. The transport's own fields are not among them.
 */
const clientConfig = (config: SurrealConfig): SurrealConfig => {
    const namespace = config.namespace;
    const database = config.database;
    const auth = config.auth;
    const variables = config.variables;
    const reconnect = config.reconnect;
    const requestTimeout = config.requestTimeout;
    const startup = config.startup;
    const expiryMargin = config.expiryMargin;
    const invalidateOnExpiry = config.invalidateOnExpiry;
    return {
        ...(namespace === undefined ? {} : { namespace }),
        ...(database === undefined ? {} : { database }),
        ...(auth === undefined ? {} : { auth }),
        ...(variables === undefined ? {} : { variables }),
        ...(reconnect === undefined ? {} : { reconnect }),
        ...(requestTimeout === undefined ? {} : { requestTimeout }),
        ...(startup === undefined ? {} : { startup }),
        ...(expiryMargin === undefined ? {} : { expiryMargin }),
        ...(invalidateOnExpiry === undefined ? {} : { invalidateOnExpiry }),
    };
};

/**
 * The client's own part of a layer whose transport applies the request timeout itself, and is
 * given its own options. The client keeps the timeout for the wait for a background start.
 */
const over = (config: SurrealConfig) => layerOf(clientConfig(config), false);

/** The WebSocket transport's options, each read by its name, with the client's two. */
const webSocketOptions = (config: WebSocketConfig): WebSocketOptions => {
    const own = config.transport;
    const reconnect = config.reconnect;
    const requestTimeout = config.requestTimeout;
    const expiryMargin = config.expiryMargin;
    const invalidateOnExpiry = config.invalidateOnExpiry;
    const dial = own?.dial;
    const health = own?.health;
    const endpoints = own?.endpoints;
    const codecs = own?.codecs;
    const heartbeat = own?.heartbeat;
    const handshakeTimeout = own?.handshakeTimeout;
    const checkVersion = own?.checkVersion;
    const streamBuffer = own?.streamBuffer;
    const resendPending = own?.resendPending;
    return {
        ...(dial === undefined ? {} : { dial }),
        ...(health === undefined ? {} : { health }),
        ...(endpoints === undefined ? {} : { endpoints }),
        ...(codecs === undefined ? {} : { codecs }),
        ...(reconnect === undefined ? {} : { reconnect }),
        ...(heartbeat === undefined ? {} : { heartbeat }),
        ...(handshakeTimeout === undefined ? {} : { handshakeTimeout }),
        ...(requestTimeout === undefined ? {} : { requestTimeout }),
        ...(expiryMargin === undefined ? {} : { expiryMargin }),
        ...(invalidateOnExpiry === undefined ? {} : { invalidateOnExpiry }),
        ...(checkVersion === undefined ? {} : { checkVersion }),
        ...(streamBuffer === undefined ? {} : { streamBuffer }),
        ...(resendPending === undefined ? {} : { resendPending }),
    };
};

/** The HTTP transport's options, each read by its name, with the client's request timeout. */
const httpOptions = (config: HttpConfig): HttpOptions => {
    const own = config.transport;
    const requestTimeout = config.requestTimeout;
    const fetch = own?.fetch;
    const codecs = own?.codecs;
    const checkVersion = own?.checkVersion;
    return {
        ...(fetch === undefined ? {} : { fetch }),
        ...(codecs === undefined ? {} : { codecs }),
        ...(requestTimeout === undefined ? {} : { requestTimeout }),
        ...(checkVersion === undefined ? {} : { checkVersion }),
    };
};

/**
 * The layer `make` gives, made as it is built, from an address that `readable` says can be read
 * as a URL. One of the right scheme that cannot be read fails the layer as a dial that could not
 * be made: making the layer does not throw, and nothing is dialled.
 */
const checked = <A, E>(
    readable: boolean,
    url: string,
    make: () => Layer.Layer<A, E>,
): Layer.Layer<A, E | SurrealConnectError> =>
    Layer.unwrap(
        Effect.suspend(
            (): Effect.Effect<Layer.Layer<A, E>, SurrealConnectError> =>
                readable
                    ? Effect.succeed(make())
                    : Effect.fail(
                          new SurrealConnectError({ attempts: 0, cause: `not a URL: ${url}` }),
                      ),
        ),
    );

const layerWebSocket: SurrealLayers["layerWebSocket"] = (url, config = {}) =>
    checked(isWebSocketUrl(url), url, () =>
        Layer.provideMerge(
            over(config),
            // An address without `/rpc` dials it with `/rpc` appended, as in 2.2.2 (ruling on
            // N05).
            WebSocketTransport.layer(webSocketEndpoint(url), webSocketOptions(config)),
        ),
    );

const layerHttp: SurrealLayers["layerHttp"] = (url, config = {}) =>
    checked(isHttpUrl(url), url, () =>
        Layer.provideMerge(
            over(config),
            HttpTransport.layer(httpEndpoint(url), httpOptions(config)),
        ),
    );

/** A `Config` that may be absent, read as `undefined` when it is. */
const optionally = <A>(
    config: Config.Config<A> | undefined,
): Effect.Effect<A | undefined, Config.ConfigError> => config ?? Effect.succeed(undefined);

/**
 * What `layerConfig` reads: the whole from one `Config`, or each field from its own. A `Config`
 * is an Effect, so it is read where it is yielded, from the `ConfigProvider` of the context, and
 * the client imports no module of `Config`, which would load Effect's schema modules (decision 10).
 */
const readConnection = (
    config: ConfigOf<ConnectionConfig>,
): Effect.Effect<ConnectionConfig, Config.ConfigError> =>
    Effect.isEffect(config)
        ? config
        : Effect.gen(function* () {
              const url = yield* config.url;
              const namespace = yield* optionally(config.namespace);
              const database = yield* optionally(config.database);
              const user = yield* optionally(config.user);
              return {
                  url,
                  ...(namespace === undefined ? {} : { namespace }),
                  ...(database === undefined ? {} : { database }),
                  ...(user === undefined ? {} : { user }),
              };
          });

/**
 * The first overload holds because a `WebSocketUrl` has the scheme `ws://` or `wss://`, so the
 * address it reads builds `layerWebSocket`, and the second because an `HttpUrl` builds
 * `layerHttp`; the third claims only what both give.
 */
function layerConfig(
    config: ConfigOf<ConnectionConfig<WebSocketUrl>>,
    options?: ConfigLayerOptions,
): Layer.Layer<Surreal | Capability.All, ConfigLayerFailure>;
function layerConfig(
    config: ConfigOf<ConnectionConfig<HttpUrl>>,
    options?: ConfigLayerOptions,
): Layer.Layer<Surreal | Capability.Endpoints | Capability.Transfer, ConfigLayerFailure>;
function layerConfig(
    config: ConfigOf<ConnectionConfig>,
    options?: ConfigLayerOptions,
): Layer.Layer<Surreal | Capability.Endpoints | Capability.Transfer, ConfigLayerFailure>;
function layerConfig(
    config: ConfigOf<ConnectionConfig>,
    options: ConfigLayerOptions = {},
): Layer.Layer<Surreal | Capability.Endpoints | Capability.Transfer, ConfigLayerFailure> {
    const { webSocket, http, ...shared } = options;
    return Layer.unwrap(
        Effect.flatMap(
            readConnection(config),
            ({
                url,
                namespace,
                database,
                user,
            }): Effect.Effect<
                Layer.Layer<Surreal | Capability.Endpoints | Capability.Transfer, StartupFailure>,
                SurrealConnectError
            > => {
                const settings = {
                    ...shared,
                    ...(namespace === undefined ? {} : { namespace }),
                    ...(database === undefined ? {} : { database }),
                    ...(user === undefined ? {} : { auth: Auth.provider(Effect.succeed(user)) }),
                };
                if (isWebSocketUrl(url)) {
                    return Effect.succeed(layerWebSocket(url, { ...settings, ...webSocket }));
                }
                if (isHttpUrl(url)) return Effect.succeed(layerHttp(url, { ...settings, ...http }));
                // As an address the layers cannot read: nothing is dialled
                return Effect.fail(
                    new SurrealConnectError({
                        attempts: 0,
                        cause: `not a WebSocket or HTTP URL: ${url}`,
                    }),
                );
            },
        ),
    );
}

/**
 * Runs `self` on a session of the connection: inside it `Surreal` is that session. Each call of
 * a session that `self` makes goes to `session`, with its namespace, database, variables and
 * authentication, and what only the connection has, `newSession`, `status`, `version`, `health`,
 * `supports`, `startup` and the transfers, is the connection's it is piped under. A pipeable:
 * `program.pipe(Surreal.withSession(session))`.
 *
 * So code written against `Surreal` runs on a session it was handed, one of `newSession` or of
 * `fork`, and one connection carries a session for each namespace, database and principal. The
 * service is a new object, frozen as the connection is; neither the connection nor the session
 * is changed, and the session ends with the scope that made it, not with `self`.
 */
const withSession =
    (session: Session) =>
    <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | Surreal> =>
        Effect.flatMap(Effect.service(Surreal), (connection) =>
            Effect.provideService(Surreal)(Object.freeze({ ...connection, ...session }))(self),
        );

/** The client. */
export class Surreal extends Context.Service<Surreal, Connection>()("surrealdb/Surreal") {
    /** The client over any transport. Merge the transport's layer to keep its capabilities. */
    static readonly layer: SurrealLayers["layer"] = layer;
    /** Transport and client in one layer, with the four capabilities. */
    static readonly layerWebSocket: SurrealLayers["layerWebSocket"] = layerWebSocket;
    /** Transport and client in one layer. HTTP has none of the four capabilities. */
    static readonly layerHttp: SurrealLayers["layerHttp"] = layerHttp;
    /**
     * `layerWebSocket` or `layerHttp` by the scheme of an address read from Effect `Config`,
     * with the namespace, database and system user read beside it.
     */
    static readonly layerConfig: SurrealLayers["layerConfig"] = layerConfig;
    /**
     * Replaces the configured `requestTimeout` for every call inside the effect it is piped to,
     * with a duration or `"none"`; `Effect.timeout` still shortens (`RequestTimeout.ts`).
     */
    static readonly withRequestTimeout: typeof withRequestTimeout = withRequestTimeout;
    /**
     * Provides a session of the connection as `Surreal` to the effect it is piped to: its calls
     * go to that session, and what only the connection has stays the connection's.
     */
    static readonly withSession: typeof withSession = withSession;
}

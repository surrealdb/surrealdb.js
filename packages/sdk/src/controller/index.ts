import { Uuid } from "@surrealdb/sqon";
import type { ApiRequest } from "../api/api";
import { createRemoteEngines } from "../engine";
import {
    AuthenticationError,
    ConnectionUnavailableError,
    InvalidSessionError,
    MissingNamespaceDatabaseError,
    PublishError,
    ServerError,
    SurrealError,
    UnavailableFeatureError,
    UnsupportedEngineError,
    UnsupportedFeatureError,
    UnsupportedVersionError,
} from "../errors";
import { abortScope, assertTimeout, throwIfAborted } from "../internal/abort";
import { assertCredential, invokeProvider, parseAuthentication } from "../internal/auth-provider";
import { backoffDelay } from "../internal/backoff";
import { awaitConnection } from "../internal/connection-wait";
import type { Feature } from "../internal/feature";
import { getSessionFromState } from "../internal/get-session-from-state";
import { ReconnectContext } from "../internal/reconnect";
import { relayIterable } from "../internal/relay";
import { RequestCredentials } from "../internal/request-credentials";
import { RetryContext } from "../internal/retry";
import { fastParseJwt, renewalDelay, tokenExpiry } from "../internal/tokens";
import type { ApiResponse } from "../query/api";
import type {
    AccessRecordAuth,
    AnyAuth,
    AuthCallable,
    AuthOrToken,
    ConnectionSession,
    ConnectionState,
    ConnectionStatus,
    ConnectOptions,
    CredentialedRequestOptions,
    DriverContext,
    EventPublisher,
    LiveMessage,
    MlExportOptions,
    NamespaceDatabase,
    Nullable,
    ProvidedAuth,
    QueryChunk,
    RequestOptions,
    RetryOptions,
    Session,
    SqlDialect,
    SqlExportOptions,
    SqlOptions,
    SqlResult,
    SqlStatements,
    SurrealEngine,
    SurrealProtocol,
    Token,
    Tokens,
    VersionInfo,
} from "../types";
import {
    type BoundQuery,
    Features,
    isVersionSupported,
    MAXIMUM_VERSION,
    MINIMUM_VERSION,
    Publisher,
} from "../utils";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A run of attempts at renewing the credentials of a session, from the first, which is
 * scheduled when the credentials change, until one succeeds or the cycle is replaced
 */
interface RenewalCycle {
    /** How many times a failed renewal has been tried again */
    retries: number;
    /** The latest failure */
    failure: AuthenticationError | undefined;
}

type ConnectionEvents = {
    connecting: [];
    connected: [string];
    disconnected: [];
    reconnecting: [];
    error: [Error];
    auth: [Tokens | null, Session];
    using: [NamespaceDatabase, Session];
};

/**
 * Options for a query made through the controller: those of the engine, and one more which only
 * the controller has a use for.
 */
export interface QueryRequestOptions extends RequestOptions {
    /**
     * Abandons the query while it is waiting to be sent, which is while the credential which it
     * is to be made with is settled, and not once it is on its way.
     *
     * For a request whose effect the caller learns of only from its answer, and has to undo then,
     * which is one that registers a live query: abandoned in flight, its answer would be dropped,
     * and nothing would be left that knows the id of what the server registered.
     */
    beforeSend?: AbortSignal;
}

export class ConnectionController implements SurrealProtocol, EventPublisher<ConnectionEvents> {
    #eventPublisher = new Publisher<ConnectionEvents>();
    #context: DriverContext;
    #state: ConnectionState | undefined;
    #engine: SurrealEngine | undefined;
    #nextEngine: SurrealEngine | undefined;
    #status: ConnectionStatus = "disconnected";
    #authProvider: ProvidedAuth | AuthCallable | undefined;
    #requestResolver: AuthCallable | undefined;
    #requestAuth: RequestCredentials | undefined;
    #renewals = new WeakMap<ConnectionSession, RenewalCycle>();
    #cachedVersion: string | undefined;
    #expiryMargin: number = 60;
    #skipRenewal: boolean = false;
    #checkVersion: boolean = false;
    #lastConnectionError: Error | undefined = undefined;

    subscribe<K extends keyof ConnectionEvents>(
        event: K,
        listener: (...payload: ConnectionEvents[K]) => void,
    ): () => void {
        return this.#eventPublisher.subscribe(event, listener);
    }

    constructor(context: DriverContext) {
        this.#context = context;
    }

    public get state(): ConnectionState | undefined {
        return this.#state;
    }

    public get status(): ConnectionStatus {
        return this.#status;
    }

    propagateError(error: Error): void {
        this.#eventPublisher.publish("error", error);
    }

    // =========================================================== //
    //                                                             //
    //                    Connection Management                    //
    //                                                             //
    // =========================================================== //

    public async connect(url: URL, options: ConnectOptions): Promise<true> {
        if (options.requestTimeout !== undefined) {
            assertTimeout(options.requestTimeout, "requestTimeout");
        }

        const authentication = parseAuthentication(options.authentication);
        const engine = this.#instanceEngine(url);

        this.#nextEngine = engine;
        this.#status = "connecting";
        this.#lastConnectionError = undefined;

        await this.#engine?.close();

        // Connect was called again synchronously. In this situation, we skip the
        // connection logic and return early.
        if (this.#nextEngine !== engine) {
            return true;
        }

        this.#engine = engine;
        this.#nextEngine = undefined;
        this.#skipRenewal = options.invalidateOnExpiry ?? false;
        this.#checkVersion = options.versionCheck ?? true;
        this.#expiryMargin = options.expiryMargin ?? 60;
        this.#authProvider = authentication.provider;
        this.#requestResolver = authentication.request?.resolve;
        this.#requestAuth = authentication.request
            ? new RequestCredentials({
                  cache: authentication.request.cache,
                  margin: () => this.#expiryMargin,
                  // A session held on the other side ends up with what was applied last
                  serialize: !engine.features.has(Features.PerRequestAuth),
              })
            : undefined;
        this.#state = {
            url,
            sessions: new Map(),
            reconnect: new ReconnectContext(options.reconnect),
            retry: RetryContext.mergeOptions(options.retry),
            requestTimeout: options.requestTimeout,
            requestTimeoutIncludesWait: options.requestTimeoutIncludesWait,
            pingInterval: options.pingInterval,
            pongTimeout: options.pongTimeout,
            rootSession: {
                ...this.#createSessionState(undefined),
                namespace: options.namespace,
                database: options.database,
            },
        };

        // Engines which present credentials with every request ask for them as they go, rather
        // than having them applied to a session
        if (this.#requestAuth && engine.features.has(Features.PerRequestAuth)) {
            this.#state.credentials = {
                token: (session, rejected, signal) => this.#requestToken(session, rejected, signal),
            };
        }

        // An engine can still publish after it was closed, when its socket finishes closing, by
        // which time another engine may have taken its place
        const whenCurrent =
            <A extends unknown[]>(listener: (...args: A) => void) =>
            (...args: A) => {
                if (this.#engine === engine) listener(...args);
            };

        engine.subscribe(
            "connected",
            whenCurrent(() => this.#onConnected()),
        );
        engine.subscribe(
            "disconnected",
            whenCurrent(() => this.#onDisconnected()),
        );
        engine.subscribe(
            "reconnecting",
            whenCurrent(() => this.#onReconnecting()),
        );
        engine.subscribe(
            "error",
            whenCurrent((error: Error) => this.#onEngineError(error)),
        );

        this.#status = "connecting";
        this.#eventPublisher.publish("connecting");
        this.#engine.open(this.#state);

        await this.ready();

        return true;
    }

    public async disconnect(): Promise<true> {
        if (this.#engine) {
            // Requests are refused from here on, while the socket can take a while to close
            this.#status = "disconnected";
            await this.#engine.close();
        }

        return true;
    }

    public async ready(): Promise<void> {
        if (this.#status === "disconnected") {
            throw this.#lastConnectionError ?? new ConnectionUnavailableError();
        }

        if (this.#status === "connected") {
            return;
        }

        await this.#eventPublisher.subscribeFirst("connected", "disconnected");

        if ((this.#status as ConnectionStatus) === "disconnected") {
            throw this.#lastConnectionError ?? new ConnectionUnavailableError();
        }
    }

    public assertFeature(feature: Feature): void {
        if (!this.#engine || !this.#cachedVersion) throw new ConnectionUnavailableError();

        if (!this.#engine.features.has(feature)) {
            throw new UnsupportedFeatureError(feature);
        }

        if (!feature.supports(this.#cachedVersion)) {
            throw new UnavailableFeatureError(feature, this.#cachedVersion);
        }
    }

    public get retry(): RetryOptions {
        if (!this.#state) throw new ConnectionUnavailableError();

        return this.#state.retry;
    }

    /** The default client side limit in milliseconds for each query request, if any */
    public get requestTimeout(): number | undefined {
        return this.#state?.requestTimeout;
    }

    /**
     * Bounds a caller's auth call's wait for the connection by the request timeout, when
     * `requestTimeoutIncludesWait` is set. Once written, the call itself is never cut short.
     */
    async #readyForCall(): Promise<void> {
        if (this.requestTimeoutIncludesWait) {
            await awaitConnection(this, undefined, this.#state?.requestTimeout);
        }
    }

    /** Whether the time a query spends waiting for the connection counts towards its limit */
    public get requestTimeoutIncludesWait(): boolean {
        return this.#state?.requestTimeoutIncludesWait ?? false;
    }

    /**
     * The version reported by the server on the most recent (re)connect, or
     * `undefined` before the first connection has been established.
     */
    public get serverVersion(): string | undefined {
        return this.#cachedVersion;
    }

    #instanceEngine(url: URL): SurrealEngine {
        const engineMap = this.#context.options.engines ?? createRemoteEngines();
        const protocol = url.protocol.slice(0, -1);
        const factory = engineMap[protocol];

        if (!factory) {
            throw new UnsupportedEngineError(protocol);
        }

        return factory(this.#context);
    }

    // =========================================================== //
    //                                                             //
    //                      Protocol Wrappers                      //
    //                                                             //
    // =========================================================== //

    health(): Promise<void> {
        if (!this.#engine) throw new ConnectionUnavailableError();
        return this.#engine?.health();
    }

    version(): Promise<VersionInfo> {
        if (!this.#engine) throw new ConnectionUnavailableError();
        return this.#engine.version();
    }

    async sessions(): Promise<Uuid[]> {
        if (!this.#engine) throw new ConnectionUnavailableError();

        this.assertFeature(Features.Sessions);

        return this.#engine.sessions();
    }

    async attach(session: Uuid): Promise<void> {
        if (!this.#engine) throw new ConnectionUnavailableError();

        this.assertFeature(Features.Sessions);

        await this.#engine.attach(session);
    }

    async detach(session: Uuid): Promise<void> {
        if (!this.#engine) throw new ConnectionUnavailableError();

        this.assertFeature(Features.Sessions);

        return this.#engine.detach(session);
    }

    async signup(auth: AccessRecordAuth, session: Session, skipOverride = false): Promise<Tokens> {
        if (!skipOverride) await this.#readyForCall();

        if (!this.#engine || !this.#state) {
            throw new ConnectionUnavailableError();
        }

        const response = await this.#engine.signup(auth, session);
        const sessionState = this.getSession(session);

        sessionState.accessToken = response.access;
        sessionState.refreshToken = response.refresh;
        sessionState.authOverriden = sessionState.authOverriden || !skipOverride;
        this.#handleAuthChanged(session);

        return response;
    }

    async signin(auth: AnyAuth, session: Session, skipOverride = false): Promise<Tokens> {
        if (!skipOverride) await this.#readyForCall();

        if (!this.#engine || !this.#state) {
            throw new ConnectionUnavailableError();
        }

        const response = await this.#engine.signin(auth, session);
        const sessionState = this.getSession(session);

        sessionState.accessToken = response.access;
        sessionState.refreshToken = response.refresh;
        sessionState.authOverriden = sessionState.authOverriden || !skipOverride;
        this.#handleAuthChanged(session);

        return response;
    }

    async authenticate(token: Token, session: Session, skipOverride = false): Promise<void> {
        if (!skipOverride) await this.#readyForCall();

        if (!this.#engine || !this.#state) {
            throw new ConnectionUnavailableError();
        }

        await this.#engine.authenticate(token, session);
        const sessionState = this.getSession(session);

        sessionState.accessToken = token;
        sessionState.authOverriden = sessionState.authOverriden || !skipOverride;
        this.#handleAuthChanged(session);
    }

    async refresh(tokens: Tokens, session: Session, skipOverride = false): Promise<Tokens> {
        if (!skipOverride) await this.#readyForCall();

        if (!this.#engine || !this.#state) {
            throw new ConnectionUnavailableError();
        }

        this.assertFeature(Features.RefreshTokens);

        const response = await this.#engine.refresh(tokens, session);
        const sessionState = this.getSession(session);

        sessionState.accessToken = response.access;
        sessionState.refreshToken = response.refresh;
        sessionState.authOverriden = sessionState.authOverriden || !skipOverride;
        this.#handleAuthChanged(session);

        return response;
    }

    async sql<T>(
        dialect: SqlDialect,
        statements: SqlStatements,
        vars: Record<string, unknown> | undefined,
        options: SqlOptions | undefined,
        session: Session,
    ): Promise<SqlResult<T>> {
        const engine = this.#engine;
        if (!engine) throw new ConnectionUnavailableError();
        this.assertFeature(Features.SqlDialects);
        if (!engine.sql) throw new UnsupportedFeatureError(Features.SqlDialects);

        return engine.sql<T>(dialect, statements, vars, options, session);
    }

    async revoke(tokens: Tokens | undefined, session: Session): Promise<void> {
        if (!this.#engine || !this.#state) {
            throw new ConnectionUnavailableError();
        }

        this.assertFeature(Features.RefreshTokens);

        const revoked = tokens ?? this.#getTokens(session);

        if (!revoked?.refresh) {
            throw new SurrealError("There is no refresh token to revoke");
        }

        await this.#engine.revoke(revoked, session);

        // A refresh token which was revoked can no longer renew the authentication of any session
        // holding it, which includes the sessions forked from the one it was issued to. Every one
        // of them forgets it before any listener is told, so a listener which throws cannot leave
        // a session holding it.
        const affected = this.#allSessions().filter(
            (sessionState) => sessionState.refreshToken === revoked.refresh,
        );

        for (const sessionState of affected) {
            sessionState.refreshToken = undefined;
        }

        // Listeners keeping the tokens of a session learn that it has no refresh token
        const failures: unknown[] = [];

        for (const sessionState of affected) {
            try {
                this.#eventPublisher.publish(
                    "auth",
                    this.#getTokens(sessionState.id) ?? null,
                    sessionState.id,
                );
            } catch (error) {
                failures.push(...listenerFailures(error));
            }
        }

        if (failures.length > 0) {
            throw new PublishError(failures);
        }
    }

    async use(what: Nullable<NamespaceDatabase>, session: Session): Promise<NamespaceDatabase> {
        if (!this.#engine || !this.#state) {
            throw new ConnectionUnavailableError();
        }

        if (what.namespace === null && what.database !== null) {
            throw new MissingNamespaceDatabaseError();
        }

        const res = await this.#engine.use(what, session);

        const namespace = res.namespace ?? what.namespace;
        const database = res.database ?? what.database;
        const sessionState = this.getSession(session);

        if (namespace === null) sessionState.namespace = undefined;
        if (database === null) sessionState.database = undefined;
        if (namespace) sessionState.namespace = namespace;
        if (database) sessionState.database = database;

        const selected: NamespaceDatabase = {
            namespace: sessionState.namespace,
            database: sessionState.database,
        };

        this.#eventPublisher.publish("using", selected, session);
        return selected;
    }

    async set(name: string, value: unknown, session: Session): Promise<void> {
        if (!this.#engine || !this.#state) {
            throw new ConnectionUnavailableError();
        }

        await this.#engine.set(name, value, session);
        const sessionState = this.getSession(session);

        sessionState.variables[name] = value;
    }

    async unset(name: string, session: Session): Promise<void> {
        if (!this.#engine || !this.#state) {
            throw new ConnectionUnavailableError();
        }

        await this.#engine.unset(name, session);
        const sessionState = this.getSession(session);

        delete sessionState.variables[name];
    }

    async invalidate(session: Session): Promise<void> {
        if (!this.#engine) throw new ConnectionUnavailableError();
        await this.#engine.invalidate(session);
        this.#handleAuthInvalidate(session);
    }

    async reset(session: Session): Promise<void> {
        if (!this.#engine || !this.#state) {
            throw new ConnectionUnavailableError();
        }

        await this.#engine.reset(session);
        const sessionState = this.getSession(session);

        sessionState.namespace = undefined;
        sessionState.database = undefined;
        sessionState.variables = {};
        this.#handleAuthInvalidate(session);

        const payload: NamespaceDatabase = {
            namespace: undefined,
            database: undefined,
        };

        this.#eventPublisher.publish("using", payload, session);
    }

    begin(session: Session): Promise<Uuid> {
        const engine = this.#engine;
        if (!engine) throw new ConnectionUnavailableError();
        this.assertFeature(Features.Transactions);

        // A transaction is begun as the identity of the session, so that is settled first rather
        // than by the first query in it, which would change it in the middle of the transaction
        return this.#whenAuthenticated(session, () => engine.begin(session));
    }

    commit(txn: Uuid, session: Session): Promise<void> {
        if (!this.#engine) throw new ConnectionUnavailableError();
        this.assertFeature(Features.Transactions);
        return this.#engine.commit(txn, session);
    }

    cancel(txn: Uuid, session: Session): Promise<void> {
        if (!this.#engine) throw new ConnectionUnavailableError();
        this.assertFeature(Features.Transactions);
        return this.#engine.cancel(txn, session);
    }

    importSql(data: string | Blob | ReadableStream, request?: RequestOptions): Promise<void> {
        const engine = this.#engine;
        if (!engine) throw new ConnectionUnavailableError();
        if (data instanceof ReadableStream || data instanceof Blob) {
            this.assertFeature(Features.ExportImportRaw);
        }
        return this.#whenAuthenticated(
            undefined,
            () => engine.importSql(data, request),
            request?.signal,
        );
    }

    exportSql(
        options: Partial<SqlExportOptions>,
        request?: RequestOptions,
    ): Promise<Response | string> {
        const engine = this.#engine;
        if (!engine) throw new ConnectionUnavailableError();
        return this.#whenAuthenticated(
            undefined,
            () => engine.exportSql(options, request),
            request?.signal,
        );
    }

    exportMlModel(
        options: MlExportOptions,
        request?: RequestOptions,
    ): Promise<Response | Uint8Array> {
        const engine = this.#engine;
        if (!engine) throw new ConnectionUnavailableError();
        return this.#whenAuthenticated(
            undefined,
            () => engine.exportMlModel(options, request),
            request?.signal,
        );
    }

    api<T>(
        path: string,
        request: ApiRequest<unknown>,
        session: Session,
        txn?: Uuid,
        options?: RequestOptions,
    ): Promise<ApiResponse<T>> {
        const engine = this.#engine;
        if (!engine) throw new ConnectionUnavailableError();
        this.assertFeature(Features.Api);
        return this.#whenAuthenticated(
            session,
            () => engine.api<T>(path, request, session, txn, options),
            options?.signal,
        );
    }

    query<T>(
        query: BoundQuery,
        session: Session,
        txn?: Uuid,
        options?: QueryRequestOptions,
    ): AsyncIterable<QueryChunk<T>> {
        const engine = this.#engine;
        if (!engine) throw new ConnectionUnavailableError();

        // Refused here, naming the feature and the version, rather than sent to a server which
        // would refuse the option as an unknown one.
        if (options?.trace?.length) this.assertFeature(Features.QueryTrace);

        // What the engine is handed is what an engine knows of, and the wait is the controller's
        const { beforeSend, ...rest } = options ?? {};
        const request = options && (beforeSend ? rest : options);

        if (!this.#needsPreparation()) {
            return engine.query(query, session, txn, request);
        }

        const prepare = async () => {
            const waiting = abortScope([request?.signal, beforeSend]);

            try {
                await this.#prepare(session, waiting.signal);
            } finally {
                waiting.dispose();
            }
        };

        // Not a generator: one cannot be returned while parked on an await, which would hold
        // back the cancel of a stream which is waiting on the server
        return relayIterable(async () => {
            await prepare();
            return engine.query<T>(query, session, txn, request);
        });
    }

    /**
     * Run a query as a different identity than the one of the session, for this query only.
     *
     * A call made as someone else must never silently run as the session. It is refused unless
     * the engine declares that it presents credentials with every request, and implements the
     * method which does so, which an engine, or something wrapping one, may not. The options
     * are those of `query()`, so that the query is abandoned by a signal the same way, and the
     * credential which is resolved for requests of the session is not asked for.
     */
    queryAs<T>(
        query: BoundQuery,
        session: Session,
        txn: Uuid | undefined,
        options: CredentialedRequestOptions,
    ): AsyncIterable<QueryChunk<T>> {
        const engine = this.#engine;
        if (!engine) throw new ConnectionUnavailableError();

        this.assertFeature(Features.PerRequestAuth);
        assertCredential(options.credential);

        if (typeof engine.queryAs !== "function") {
            throw new UnsupportedFeatureError(Features.PerRequestAuth);
        }

        if (options.trace?.length) this.assertFeature(Features.QueryTrace);

        return engine.queryAs<T>(query, session, txn, options);
    }

    /**
     * Import as a different identity than the one of the connection, for this import only. As for
     * `queryAs()`, it is refused rather than run as the connection when the engine cannot present
     * the credential.
     */
    importSqlAs(
        data: string | Blob | ReadableStream,
        request: CredentialedRequestOptions,
    ): Promise<void> {
        const engine = this.#credentialedEngine(request.credential);

        if (typeof engine.importSqlAs !== "function") {
            throw new UnsupportedFeatureError(Features.PerRequestAuth);
        }

        if (data instanceof ReadableStream || data instanceof Blob) {
            this.assertFeature(Features.ExportImportRaw);
        }

        return engine.importSqlAs(data, request);
    }

    /**
     * Export as a different identity than the one of the connection, for this export only. See
     * `importSqlAs()`.
     */
    exportSqlAs(
        options: Partial<SqlExportOptions>,
        request: CredentialedRequestOptions,
    ): Promise<Response | string> {
        const engine = this.#credentialedEngine(request.credential);

        if (typeof engine.exportSqlAs !== "function") {
            throw new UnsupportedFeatureError(Features.PerRequestAuth);
        }

        return engine.exportSqlAs(options, request);
    }

    /**
     * Export a model as a different identity than the one of the connection, for this export
     * only. See `importSqlAs()`.
     */
    exportMlModelAs(
        options: MlExportOptions,
        request: CredentialedRequestOptions,
    ): Promise<Response | Uint8Array> {
        const engine = this.#credentialedEngine(request.credential);

        if (typeof engine.exportMlModelAs !== "function") {
            throw new UnsupportedFeatureError(Features.PerRequestAuth);
        }

        return engine.exportMlModelAs(options, request);
    }

    /**
     * Invoke a custom API as a different identity than the one of the session, for this call
     * only. See `importSqlAs()`.
     */
    apiAs<T>(
        path: string,
        request: ApiRequest<unknown>,
        session: Session,
        txn: Uuid | undefined,
        options: CredentialedRequestOptions,
    ): Promise<ApiResponse<T>> {
        const engine = this.#credentialedEngine(options.credential);
        this.assertFeature(Features.Api);

        if (typeof engine.apiAs !== "function") {
            throw new UnsupportedFeatureError(Features.PerRequestAuth);
        }

        return engine.apiAs<T>(path, request, session, txn, options);
    }

    /**
     * The engine for a call which is made as someone else, which must never be made as the
     * connection instead: it is refused unless the engine declares that it presents credentials
     * with every request.
     */
    #credentialedEngine(credential: AuthOrToken): SurrealEngine {
        const engine = this.#engine;
        if (!engine) throw new ConnectionUnavailableError();

        this.assertFeature(Features.PerRequestAuth);
        assertCredential(credential);

        return engine;
    }

    gql<T>(
        query: BoundQuery,
        session: Session,
        txn?: Uuid,
        options?: RequestOptions,
    ): AsyncIterable<QueryChunk<T>> {
        if (!this.#engine) throw new ConnectionUnavailableError();
        return this.#engine.gql(query, session, txn, options);
    }

    liveQuery(id: Uuid): AsyncIterable<LiveMessage> {
        if (!this.#engine) throw new ConnectionUnavailableError();
        return this.#engine.liveQuery(id);
    }

    // =========================================================== //
    //                                                             //
    //                       Status Callbacks                      //
    //                                                             //
    // =========================================================== //

    async #onConnected(): Promise<void> {
        try {
            const { version } = await this.version();

            // Cache the version for feature checks
            this.#cachedVersion = version;

            // Perform version check
            if (this.#checkVersion && !isVersionSupported(version)) {
                throw new UnsupportedVersionError(version, MINIMUM_VERSION, MAXIMUM_VERSION);
            }

            // Restore all previous sessions
            for (const session of this.#allSessions()) {
                // Ensure the session exists on the server
                if (session.id) await this.attach(session.id);
                await this.#restoreSession(session);
            }

            // Signal engine that sessions are restored and pending calls can be sent
            this.#engine?.ready(version);

            this.#lastConnectionError = undefined;
            this.#status = "connected";
            this.#eventPublisher.publish("connected", version);
        } catch (err: unknown) {
            this.#lastConnectionError = err as Error;
            this.#eventPublisher.publish("error", err as Error);
            this.#engine?.close();
            return;
        }
    }

    #onDisconnected(): void {
        for (const session of this.#allSessions()) {
            this.#cancelAuthRenewal(session.id);
        }

        this.#requestAuth?.clear();
        this.#requestAuth = undefined;
        this.#state = undefined;
        this.#engine = undefined;
        this.#status = "disconnected";
        this.#eventPublisher.publish("disconnected");
    }

    #onReconnecting(): void {
        this.#status = "reconnecting";
        this.#eventPublisher.publish("reconnecting");
    }

    #onEngineError(error: Error): void {
        this.#lastConnectionError = error;
        this.#eventPublisher.publish("error", error);
    }

    // =========================================================== //
    //                                                             //
    //                   Authentication Handling                   //
    //                                                             //
    // =========================================================== //

    #getTokens(session: Session): Tokens | undefined {
        const sessionState = this.getSession(session);

        if (!sessionState.accessToken) {
            return undefined;
        }

        return {
            access: sessionState.accessToken,
            refresh: sessionState.refreshToken,
        };
    }

    async #applyAuthProvider(session: Session): Promise<boolean> {
        const provider = this.#authProvider;

        if (!provider) {
            return false;
        }

        const computed = await invokeProvider(provider, session);

        if (computed === null) {
            return false;
        }

        if (typeof computed === "string") {
            await this.authenticate(computed, session, true);
        } else {
            await this.signin(computed, session, true);
        }

        return true;
    }

    // =========================================================== //
    //                                                             //
    //                  Authentication Per Request                 //
    //                                                             //
    // =========================================================== //

    /**
     * Whether requests wait for credentials to be applied to their session. This is for
     * engines which hold credentials in a server side session: when the credentials change,
     * the session is authenticated again before the request is sent.
     */
    #needsPreparation(): boolean {
        return !!this.#requestAuth && !this.#engine?.features.has(Features.PerRequestAuth);
    }

    /**
     * Run a request once the session holds a current credential, for as long as it is wanted:
     * when the signal of the request aborts while the credential is being settled, the request is
     * not made, and fails with the reason of the signal.
     */
    #whenAuthenticated<T>(
        session: Session,
        run: () => Promise<T>,
        signal?: AbortSignal,
    ): Promise<T> {
        if (!this.#needsPreparation()) return run();

        return this.#prepare(session, signal).then(run);
    }

    /**
     * Make sure the session holds a current credential before a request is sent on it.
     *
     * The request is only waiting for it. When its signal aborts, the wait ends with the reason of
     * the signal, which wins over a resolver which fails at the same moment, and nothing which has
     * begun is undone: a credential which is being applied to the session is applied in full,
     * for the next request, and one which has not begun to be resolved is not resolved for a
     * request which is no longer there.
     */
    async #prepare(session: Session, signal?: AbortSignal): Promise<void> {
        const requestAuth = this.#requestAuth;
        const resolver = this.#requestResolver;

        throwIfAborted(signal);

        if (!requestAuth || !resolver) return;

        // The user took over authentication of this session
        if (this.getSession(session).authOverriden) return;

        try {
            await this.#applyResolved(requestAuth, resolver, session, signal);
        } catch (error) {
            throwIfAborted(signal);
            throw error;
        }
    }

    async #applyResolved(
        requestAuth: RequestCredentials,
        resolver: AuthCallable,
        session: Session,
        signal: AbortSignal | undefined,
    ): Promise<void> {
        await requestAuth.get(
            session,
            async () => {
                const provided = await invokeProvider(resolver, session);
                const sessionState = this.getSession(session);

                if (provided === null) {
                    if (sessionState.accessToken) await this.invalidate(session);
                    return undefined;
                }

                if (typeof provided === "string") {
                    // Nothing to tell the server when the session already presents this very token
                    if (provided !== sessionState.accessToken) {
                        await this.authenticate(provided, session, true);
                    }

                    return provided;
                }

                return (await this.signin(provided, session, true)).access;
            },
            undefined,
            signal,
        );
    }

    /**
     * Resolve the token a request on a session presents, for engines which present
     * credentials with every request. Nothing is applied to the session and no timers are
     * started, so a request which is the only thing alive does not keep the process running.
     *
     * The request which asks may be abandoned meanwhile, which is for it to handle, in
     * `fetchSurreal`: it stops waiting, and what is resolved is kept for the requests which follow.
     */
    async #requestToken(
        session: Session,
        rejected?: string,
        signal?: AbortSignal,
    ): Promise<string | undefined> {
        const requestAuth = this.#requestAuth;
        const resolver = this.#requestResolver;
        const engine = this.#engine;

        if (!requestAuth || !resolver || !engine) {
            throw new ConnectionUnavailableError();
        }

        // The user took over authentication of this session
        const sessionState = this.getSession(session);

        if (sessionState.authOverriden) return sessionState.accessToken;

        return requestAuth.get(
            session,
            async () => {
                const provided = await invokeProvider(resolver, session);

                if (provided === null) return undefined;
                if (typeof provided === "string") return provided;

                // Over HTTP this exchanges the details for a token, and nothing else
                return (await engine.signin(provided, session)).access;
            },
            rejected,
            signal,
        );
    }

    #cancelAuthRenewal(session: Session): void {
        if (!this.#state) return;
        const sessionState = this.getSession(session);
        this.#renewals.delete(sessionState);
        if (!sessionState.authRenewal) return;
        clearTimeout(sessionState.authRenewal);
        sessionState.authRenewal = undefined;
    }

    #handleAuthChanged(session: Session): void {
        if (!this.#state) return;

        const sessionState = this.getSession(session);
        const tokens = this.#getTokens(session);

        if (!tokens) return;

        this.#cancelAuthRenewal(session);
        this.#eventPublisher.publish("auth", tokens, session);

        // Credentials resolved per request are renewed by the requests which need them
        if (this.#requestAuth && !sessionState.authOverriden) return;

        // Schedule token renewal
        const payload = fastParseJwt(tokens.access);

        if (!payload || !payload.exp) return;

        const now = Math.floor(Date.now() / 1000);
        const remaining = Math.max(payload.exp - now, 0);
        const delay = renewalDelay(remaining, this.#expiryMargin);

        const cycle: RenewalCycle = { retries: 0, failure: undefined };

        this.#renewals.set(sessionState, cycle);
        this.#scheduleRenewalTimer(session, cycle, delay * 1000, () => this.#renew(session, cycle));
    }

    #scheduleRenewalTimer(
        session: Session,
        cycle: RenewalCycle,
        delayMs: number,
        action: () => void,
    ): void {
        const sessionState = this.getSession(session);
        const targetTime = Date.now() + Math.max(delayMs, 0);

        const tick = () => {
            if (!this.#isCurrentRenewal(session, cycle)) return;

            const remaining = targetTime - Date.now();
            if (remaining > 0) {
                const nextDelay = Math.min(remaining, ONE_DAY_MS);
                sessionState.authRenewal = setTimeout(tick, nextDelay);
            } else {
                sessionState.authRenewal = undefined;
                action();
            }
        };

        const firstDelay = Math.min(Math.max(delayMs, 0), ONE_DAY_MS);
        sessionState.authRenewal = setTimeout(tick, firstDelay);
    }

    #isCurrentRenewal(session: Session, cycle: RenewalCycle): boolean {
        return (
            this.#state !== undefined &&
            this.hasSession(session) &&
            this.#renewals.get(this.getSession(session)) === cycle
        );
    }

    #renew(session: Session, cycle: RenewalCycle): void {
        if (!this.#isCurrentRenewal(session, cycle)) return;

        this.getSession(session).authRenewal = undefined;
        this.#applyAuthentication(session).catch((error) =>
            this.#renewalFailed(session, cycle, error),
        );
    }

    /**
     * A renewal failed. Left alone, the session would hold a token which is about to expire with
     * nothing scheduled to ever replace it, so the renewal is tried again, backing off like a
     * reconnect does, for as long as the token is valid. A renewal which succeeds, a new sign in,
     * an invalidated or closed session, and a lost connection all replace or cancel the cycle,
     * which makes a failure which arrives late a thing of the past. Once the token has expired
     * the session is invalidated, rather than lingering in an unknown state.
     *
     * The failure is reported once for the cycle, and not for every attempt, followed by the
     * last one when the session is invalidated.
     */
    #renewalFailed(session: Session, cycle: RenewalCycle, error: unknown): void {
        if (!this.#state || !this.#isCurrentRenewal(session, cycle)) return;

        const failure =
            error instanceof AuthenticationError ? error : new AuthenticationError(error);

        cycle.failure = failure;

        if (cycle.retries === 0) {
            this.#eventPublisher.publish("error", failure);
        }

        const sessionState = this.getSession(session);
        const expiry = sessionState.accessToken ? tokenExpiry(sessionState.accessToken) : undefined;
        const remaining = expiry === undefined ? 0 : expiry * 1000 - Date.now();

        // Expired already, or nothing is known about its expiry
        if (remaining <= 0) {
            this.#giveUpRenewal(session, cycle);
            return;
        }

        // The delays are those of reconnecting, which is what failing to reach whatever
        // provides the credentials resembles. How many attempts are made is for the token to
        // decide, and not for the number of reconnect attempts to.
        const options = this.#state.reconnect.options;
        const delay = options.enabled
            ? backoffDelay(options, cycle.retries + 1)
            : Number.POSITIVE_INFINITY;

        // No further attempt fits in what is left of the token
        if (delay >= remaining) {
            this.#scheduleRenewalTimer(session, cycle, remaining, () =>
                this.#giveUpRenewal(session, cycle),
            );
            return;
        }

        cycle.retries++;
        this.#scheduleRenewalTimer(session, cycle, delay, () => this.#renew(session, cycle));
    }

    #giveUpRenewal(session: Session, cycle: RenewalCycle): void {
        if (!this.#isCurrentRenewal(session, cycle)) return;

        const failure = cycle.failure;

        this.#abortAuthentication(session).then(
            () => {
                if (failure) this.#eventPublisher.publish("error", failure);
            },
            (error) => {
                // The server could not be told, but the session is not to be kept either
                if (this.#state && this.hasSession(session)) this.#handleAuthInvalidate(session);

                this.#eventPublisher.publish(
                    "error",
                    error instanceof AuthenticationError ? error : new AuthenticationError(error),
                );
            },
        );
    }

    async #abortAuthentication(session: Session): Promise<void> {
        if (!this.#state) return;

        const sessionState = this.getSession(session);

        if (sessionState.accessToken) {
            await this.invalidate(session);
        }
    }

    async #applyAuthentication(session: Session): Promise<void> {
        const sessionState = this.getSession(session);

        // Credentials resolved per request are applied when a request needs them. Whatever the
        // session held belongs to a connection or session which no longer exists.
        if (this.#requestAuth && !sessionState.authOverriden) {
            this.#requestAuth.forget(session);

            if (sessionState.accessToken) this.#handleAuthInvalidate(session);

            return;
        }

        // Skip renewal if requested
        if (this.#skipRenewal) {
            await this.#abortAuthentication(session);
            return;
        }

        // Attempt to reuse the previous access token
        if (sessionState.accessToken) {
            const payload = fastParseJwt(sessionState.accessToken);

            if (payload?.exp) {
                const now = Math.floor(Date.now() / 1000);
                const remaining = Math.max(payload.exp - now, 0);

                if (remaining > renewalDelay(remaining, this.#expiryMargin)) {
                    try {
                        await this.authenticate(sessionState.accessToken, session, true);
                        return;
                    } catch (err) {
                        if (!(err instanceof ServerError)) throw err;
                    }
                }
            }
        }

        // Attempt to issue a new access token
        if (sessionState.refreshToken) {
            const tokens = this.#getTokens(session);

            if (tokens) {
                try {
                    await this.refresh(tokens, session, true);
                    return;
                } catch (err) {
                    if (!(err instanceof ServerError)) throw err;
                }
            }
        }

        // Attempt to invoke the authentication provider
        if (!sessionState.authOverriden) {
            const applied = await this.#applyAuthProvider(session);

            if (applied) {
                return;
            }
        }

        // Options exhausted, abort the authentication
        await this.#abortAuthentication(session);
    }

    #handleAuthInvalidate(session: Session): void {
        if (!this.#state) return;
        const sessionState = this.getSession(session);

        sessionState.accessToken = undefined;
        sessionState.refreshToken = undefined;

        this.#requestAuth?.forget(session);
        this.#cancelAuthRenewal(session);
        this.#eventPublisher.publish("auth", null, session);
    }

    // =========================================================== //
    //                                                             //
    //                      Session Management                     //
    //                                                             //
    // =========================================================== //

    hasSession(session: Session): boolean {
        if (!this.#state) return false;
        if (session === undefined) return true;
        return this.#state.sessions.has(session);
    }

    getSession(session: Session): ConnectionSession {
        if (!this.#state) throw new ConnectionUnavailableError();
        return getSessionFromState(this.#state, session);
    }

    async createSession(clone: Session | null): Promise<Session> {
        if (!this.#state) throw new ConnectionUnavailableError();

        this.assertFeature(Features.Sessions);

        const sessionId = Uuid.v4();
        await this.attach(sessionId);

        if (clone === null) {
            this.#state.sessions.set(sessionId, this.#createSessionState(sessionId));
        } else {
            const state = this.#cloneSessionState(sessionId, clone);
            this.#state.sessions.set(sessionId, state);
            await this.#restoreSession(state);
        }

        return sessionId;
    }

    async destroySession(session: Session): Promise<void> {
        if (!this.#state) throw new ConnectionUnavailableError();

        if (!session || !this.#state.sessions.has(session)) {
            throw new InvalidSessionError(session);
        }

        await this.detach(session);

        this.#cancelAuthRenewal(session);
        this.#requestAuth?.forget(session);
        this.#state.sessions.delete(session);
    }

    #allSessions(): ConnectionSession[] {
        if (!this.#state) return [];
        return [this.#state.rootSession, ...Array.from(this.#state.sessions.values())];
    }

    #createSessionState(id: Session): ConnectionSession {
        return {
            id,
            variables: {},
            namespace: undefined,
            database: undefined,
            accessToken: undefined,
            refreshToken: undefined,
            authRenewal: undefined,
            authOverriden: false,
        };
    }

    #cloneSessionState(newId: Session, existingId: Session): ConnectionSession {
        const state = this.getSession(existingId);

        return {
            id: newId,
            variables: { ...state.variables },
            namespace: state.namespace,
            database: state.database,
            accessToken: state.accessToken,
            refreshToken: state.refreshToken,
            authRenewal: undefined,
            authOverriden: false,
        };
    }

    // Expects the session to already be attached on the server
    async #restoreSession(session: ConnectionSession): Promise<void> {
        // Apply selected namespace and database
        if (session.namespace || session.database) {
            const what: NamespaceDatabase = {
                namespace: session.namespace,
                database: session.database,
            };

            await this.use(what, session.id);
        }

        // Apply defined variables
        for (const [name, value] of Object.entries(session.variables)) {
            await this.set(name, value, session.id);
        }

        // Apply authentication
        await this.#applyAuthentication(session.id);
    }
}

/**
 * The errors which listeners threw, out of the `PublishError` which reports them. A session's
 * listeners are reached through publishers of their own, so the errors may be nested several deep.
 */
function listenerFailures(error: unknown): unknown[] {
    return error instanceof PublishError ? error.causes.flatMap(listenerFailures) : [error];
}

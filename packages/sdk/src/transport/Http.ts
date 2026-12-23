/**
 * The HTTP transport: one `fetch` per call (decision 15).
 *
 * Ported from 2.2.2 `packages/sdk/src/engine/http.ts`: the same endpoint, headers and format
 * negotiation, the methods HTTP answers itself, and the session's variables merged into a query.
 * There is no connection to lose, so there is no reconnect schedule, no machine and no supervisor
 * (decision 34). The server keeps no session for HTTP; the caller passes what the session holds
 * with each call.
 *
 * Interrupting a call aborts its `fetch` through the signal Effect gives it: the fiber's
 * interruption is the only cancellation there is. As over WebSocket, interruption abandons and does
 * not undo (decision 20): a request the server received runs on.
 *
 * Closing the layer's scope ends dispatch: a call made after it fails with
 * `SurrealConnectionUnavailableError` `closed`, unsent, and a call in flight is aborted and fails
 * with `SurrealCallTerminatedError` `closed` (decision 22).
 *
 * The layer (`HttpTransport.layer`) keeps a ledger of what each session asked for, learned from
 * the calls it carries (`internal/sessions.ts`), and sends it with every call: the namespace and
 * the database as headers, the token as the `Authorization` header, the variables under a query's
 * own. It provides the transport and `Capability.Endpoints`: HTTP has none of the four
 * capabilities of a connection (decision 30).
 */

import type { Codecs } from "@surrealdb/connection";
import type { ValueCodec } from "@surrealdb/sqon";
import { CborCodec } from "@surrealdb/sqon";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { AccessToken } from "../Brand.ts";
import * as Capability from "../Capability.ts";
import {
    deliveryOf,
    type ServerFailure,
    SurrealCallTerminatedError,
    SurrealConnectError,
    SurrealConnectionUnavailableError,
    SurrealEncodeError,
    SurrealHttpError,
    SurrealProtocolError,
    SurrealTimeoutError,
    SurrealUnsupportedVersionError,
    type SurrealUsageError,
} from "../errors.ts";
import { type BatchTransport, batchVersion } from "../internal/batch.ts";
import { exactBuffer } from "../internal/bytes.ts";
import type { RpcRequest } from "../internal/calls.ts";
import { leftOf, renewingStream } from "../internal/endpoint-renewal.ts";
import { askEndpoint, type EndpointSite, streamEndpoint } from "../internal/endpoints.ts";
import {
    askHealth,
    type HealthError as HealthFailure,
    type Fetch as HealthFetch,
} from "../internal/health.ts";
import {
    answerFormatOf,
    bodyFormatOf,
    endpointOf,
    formatsFor,
    type HttpSession,
    headersOf,
    initialNegotiation,
    isLocal,
    learn,
    type Negotiation,
    type Offered,
    paramsOf,
} from "../internal/http.ts";
import { traced } from "../internal/rpc-span.ts";
import { readServerError } from "../internal/server-error.ts";
import { watchedLedger } from "../internal/session-view.ts";
import {
    copyThrough,
    type Delivered,
    type Provider,
    providedCall,
    type SessionKey,
    type SessionView,
    type Tokens,
    tokensOf,
} from "../internal/sessions.ts";
import { resolveBlocks } from "../internal/shaped.ts";
import {
    isVersionSupported,
    MAXIMUM_VERSION,
    MINIMUM_VERSION,
    supports,
} from "../internal/version.ts";
import { limitOf } from "../RequestTimeout.ts";
import type { HttpUrl } from "../Url.ts";
import {
    type Call,
    type CheckedCall,
    type ConnectionStatus,
    connection,
    type EndpointAnswer,
    type EndpointFailure,
    type EndpointRequest,
    type EndpointsShape,
    type HttpTransportLayer,
    type HttpTransportShape,
    type ReadyFailure,
    type RequestFailure,
    type Restored,
    SurrealTransport,
} from "./Transport.ts";

/** The `fetch` the transport calls. The global one by default. */
export type Fetch = HealthFetch;

export interface HttpOptions {
    readonly fetch?: Fetch;
    /**
     * The codecs. `cbor`, and `cbor.2` and `shaped` when given; `cbor` and `cbor.2` by default.
     * With a `shaped` codec, `shaped` is asked for once a `cbor.2` answer has shown the server to
     * be 4.0 or later, and request bodies are written in it once an answer came in it, as 2.2.2's
     * `shaped` option does over HTTP.
     */
    readonly codecs?: Codecs;
    /** How long a call may take. No limit by default. */
    readonly requestTimeout?: Duration.Input;
    /** Whether to refuse a server outside the supported versions. Yes by default. */
    readonly checkVersion?: boolean;
    /** HTTP has no connection to lose, so it has no reconnect schedule. */
    readonly reconnect?: never;
}

/** What a call over HTTP can fail with. Exact: nothing else can happen. */
export type HttpCallError =
    | SurrealCallTerminatedError
    | SurrealTimeoutError<true>
    | SurrealTimeoutError<false>
    | SurrealEncodeError
    | SurrealProtocolError
    | SurrealHttpError
    | ServerFailure;

/** What the health check can fail with: the request, or the server's answer that it is unwell. */
export type HealthError = HealthFailure;

export interface HttpConnection {
    /** One call: one `fetch`. The session's state travels with it. */
    readonly request: (
        request: RpcRequest,
        session?: HttpSession,
        options?: { readonly timeout?: Duration.Input },
    ) => Effect.Effect<unknown, HttpCallError>;
    /** A value as the next request's body would carry it: through the codec it would be written with. */
    readonly copy: (value: unknown) => unknown;
    /** The `fetch` it calls, for the server's endpoints beside `/rpc`. */
    readonly fetch: Fetch;
    /** Asks the server's `/health` endpoint, with no credential (`rpc.ts:209-225`). */
    readonly health: Effect.Effect<void, HealthError>;
    /** The same, within `timeout`, or with no limit. */
    readonly healthWithin: (
        timeout: Duration.Input | undefined,
    ) => Effect.Effect<void, HealthError>;
}

const defaultCodecs: Codecs = {
    cbor: new CborCodec({}),
    cbor2: new CborCodec({ version: 2 }),
};

const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype;

/** The error of a request that failed below HTTP. It may have reached the server. */
const lost = (method: RpcRequest["method"]) => () =>
    new SurrealCallTerminatedError({ method, reason: "disconnected" });

/**
 * The wait a `Retry-After` header asks for: a number of seconds, or a date measured from `now`
 * (RFC 9110, section 10.2.3). A date already passed asks for no wait. Anything else is no value.
 */
const retryAfterOf = (header: string | null, now: number): Duration.Duration | undefined => {
    if (header === null) return undefined;
    const text = header.trim();
    if (/^\d+$/.test(text)) return Duration.seconds(Number(text));
    const at = Date.parse(text);
    if (Number.isNaN(at)) return undefined;
    return Duration.millis(Math.max(0, at - now));
};

/** Reads the body of a failed answer as text, for the error, with the wait it asks for. */
const failedWith = (
    response: Response,
    method: RpcRequest["method"],
): Effect.Effect<never, SurrealCallTerminatedError | SurrealHttpError> =>
    Effect.flatMap(Effect.tryPromise({ try: () => response.text(), catch: lost(method) }), (body) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) => {
            const retryAfter = retryAfterOf(response.headers.get("retry-after"), now);
            return Effect.fail(
                new SurrealHttpError({
                    status: response.status,
                    ...(response.statusText === "" ? {} : { statusText: response.statusText }),
                    body,
                    ...(retryAfter === undefined ? {} : { retryAfter }),
                }),
            );
        }),
    );

/** Reads an RPC envelope: its result, or the server's error. */
const envelope = (
    read: (bytes: Uint8Array) => unknown,
    bytes: Uint8Array,
): Effect.Effect<unknown, SurrealProtocolError | ServerFailure> =>
    Effect.suspend((): Effect.Effect<unknown, SurrealProtocolError | ServerFailure> => {
        let decoded: unknown;
        try {
            decoded = read(bytes);
        } catch (cause) {
            return Effect.fail(new SurrealProtocolError({ reason: "unreadable-frame", cause }));
        }
        if (!isPlainObject(decoded)) {
            return Effect.fail(
                new SurrealProtocolError({ reason: "unreadable-frame", cause: decoded }),
            );
        }
        if ("error" in decoded && decoded.error !== undefined && decoded.error !== null) {
            return Effect.fail(readServerError(decoded.error));
        }
        if ("result" in decoded) return Effect.succeed(decoded.result);
        return Effect.fail(
            new SurrealProtocolError({ reason: "unexpected-answer", cause: decoded }),
        );
    });

/** Internal: only the paired HTTP service installs this ceiling. */
export const scopedQueryBytes = Context.Reference<number | undefined>("surrealdb/HttpQueryBytes", {
    defaultValue: () => undefined,
});

/** Makes the HTTP transport of one address. It holds what it learned of the server's formats. */
export const make = (url: HttpUrl, options: HttpOptions = {}): HttpConnection => {
    const fetch: Fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    const codecs = options.codecs ?? defaultCodecs;
    const shapedCodec = codecs.shaped;
    const offered: Offered = {
        cbor2: codecs.cbor2 !== undefined,
        shaped: shapedCodec !== undefined,
    };
    const rpc = endpointOf(url, { kind: "rpc" });
    let negotiation: Negotiation = initialNegotiation;
    let calls = 0;

    /**
     * The codec of a format. A shaped codec is a `cbor.2` codec with one tag added, so it reads
     * and writes `cbor.2` as well; it is only ever chosen with a shaped codec given.
     */
    const codecOf = (format: "shaped" | "cbor2" | "cbor"): ValueCodec<Uint8Array> =>
        format === "shaped"
            ? (shapedCodec ?? codecs.cbor)
            : format === "cbor2"
              ? (codecs.cbor2 ?? codecs.cbor)
              : codecs.cbor;

    /** Reads an answer in its format; a shaped one has its blocks read as rows, in its own scope. */
    const readerOf =
        (format: "shaped" | "cbor2" | "cbor") =>
        (bytes: Uint8Array): unknown =>
            format === "shaped" && shapedCodec !== undefined
                ? resolveBlocks(shapedCodec.decode<unknown>(bytes), shapedCodec)
                : codecOf(format).decode<unknown>(bytes);

    const request = (
        call: RpcRequest,
        session: HttpSession = {},
        callOptions: { readonly timeout?: Duration.Input } = {},
    ): Effect.Effect<unknown, HttpCallError> =>
        Effect.withFiber((fiber): Effect.Effect<unknown, HttpCallError> => {
            if (isLocal(call.method, call.params)) return Effect.succeed(undefined);
            const formats = formatsFor(offered, negotiation);
            const params = paramsOf(call.method, call.params, session);
            calls += 1;
            let body: Uint8Array;
            try {
                body = codecOf(bodyFormatOf(offered, negotiation)).encode({
                    id: calls,
                    method: call.method,
                    ...(params === undefined ? {} : { params }),
                });
            } catch (cause) {
                return Effect.fail(new SurrealEncodeError({ path: "", cause }));
            }
            const limit = call.method === "query" ? fiber.getRef(scopedQueryBytes) : undefined;
            if (limit !== undefined && (limit === 0 || body.byteLength > limit)) {
                return Effect.fail(
                    new SurrealEncodeError({
                        path: "request.body",
                        cause: { reason: "query-body-too-large", limit, bytes: body.byteLength },
                    }),
                );
            }
            // Set when `fetch` is called: from then on the request may have reached the server.
            let started = false;
            // A failed answer is never sent again, a 503 with `Retry-After` included: a gateway
            // or a server may have run the call before it answered so, and nothing in the answer
            // proves it did not. The caller decides from the status.
            const exchange: Effect.Effect<unknown, HttpCallError> = Effect.gen(function* () {
                const response = yield* Effect.tryPromise({
                    try: (signal) => {
                        started = true;
                        return fetch(rpc, {
                            method: "POST",
                            headers: headersOf(formats, session),
                            body: exactBuffer(body),
                            signal,
                        });
                    },
                    catch: lost(call.method),
                });
                if (response.status !== 200) return yield* failedWith(response, call.method);
                const contentType = response.headers.get("Content-Type");
                negotiation = learn(offered, negotiation, contentType);
                const buffer = yield* Effect.tryPromise({
                    try: () => response.arrayBuffer(),
                    catch: lost(call.method),
                });
                return yield* envelope(
                    readerOf(answerFormatOf(offered, contentType)),
                    new Uint8Array(buffer),
                );
            });
            const timeout = callOptions.timeout;
            return timeout === undefined
                ? exchange
                : Effect.timeoutOrElse(exchange, {
                      duration: timeout,
                      orElse: () =>
                          Effect.fail(
                              started
                                  ? new SurrealTimeoutError({ sent: true })
                                  : new SurrealTimeoutError({ sent: false }),
                          ),
                  });
        });

    const healthWithin = (timeout: Duration.Input | undefined) =>
        Effect.suspend(() =>
            askHealth(
                fetch,
                endpointOf(url, { kind: "health" }),
                headersOf(formatsFor(offered, negotiation), {}),
                timeout,
            ),
        );

    const copy = (value: unknown): unknown =>
        copyThrough(codecOf(bodyFormatOf(offered, negotiation)))(value);
    return { request, copy, health: healthWithin(options.requestTimeout), healthWithin, fetch };
};

// ---------------------------------------------------------------------------------------------
// The layer
// ---------------------------------------------------------------------------------------------

/** What a session holds, as an HTTP call carries it. */
const sessionOf = (view: SessionView | undefined): HttpSession =>
    view === undefined
        ? {}
        : {
              ...(view.namespace === undefined ? {} : { namespace: view.namespace }),
              ...(view.database === undefined ? {} : { database: view.database }),
              ...(view.access === undefined ? {} : { token: view.access }),
              variables: view.variables,
          };

/** What a session holds, as a sign-in carries it: its selection, and no token. */
const withoutToken = (view: SessionView | undefined): HttpSession =>
    view === undefined
        ? {}
        : {
              ...(view.namespace === undefined ? {} : { namespace: view.namespace }),
              ...(view.database === undefined ? {} : { database: view.database }),
          };

/** The calls that authenticate a session: a 401 is their own answer, never a stale token. */
const authenticates = (method: RpcRequest["method"]): boolean =>
    method === "signin" || method === "signup" || method === "authenticate" || method === "refresh";

/**
 * How a call ended, for what it did to its session. A call that was interrupted may have reached
 * the server, so it counts as unknown: a refresh token it carried is spent.
 */
const deliveredOf = (exit: Exit.Exit<unknown, HttpCallError>): Delivered => {
    if (Exit.isSuccess(exit)) return { kind: "answered", value: exit.value };
    const found = Exit.findErrorOption(exit);
    if (found._tag === "None") return { kind: "unknown" };
    switch (deliveryOf(found.value)) {
        case "outcome-unknown":
            return { kind: "unknown" };
        case "answered":
        case "never-sent":
            return { kind: "refused" };
    }
};

/**
 * The layer of one HTTP address: the transport alone. It is built at once; the server's version
 * is asked in a fiber of the layer's scope, and `ready` completes when it has answered, or fails
 * when it could not be asked or is out of range (decision 23). It cannot fail and needs nothing.
 */
export const layer = (url: HttpUrl, options: HttpOptions = {}): HttpTransportLayer =>
    Layer.effectContext(
        Effect.gen(function* () {
            const http = make(url, options);
            const watched = yield* watchedLedger(http.copy);
            const ledger = watched.ledger;
            const status = yield* SubscriptionRef.make<ConnectionStatus>("connecting");
            // A 401 renewal of a session's token is reported as a restore is over a socket, so
            // that the transport is the one writer of the client's token (N03).
            const renewals = yield* PubSub.unbounded<Restored>();
            yield* Effect.addFinalizer(() => PubSub.shutdown(renewals));
            const started = Deferred.makeUnsafe<void, ReadyFailure>();
            const checkVersion = options.checkVersion ?? true;
            let version: string | undefined;

            const timeout =
                options.requestTimeout === undefined ? {} : { timeout: options.requestTimeout };

            /**
             * Whether a renewal begun for `provider` after `refused` was refused may still act:
             * the session is still that provider's, and still holds the refused token.
             */
            const stillFor = (
                session: SessionKey,
                provider: Provider,
                refused: AccessToken,
            ): boolean => {
                const held = ledger.view(session)?.access;
                return (
                    ledger.providerOf(session) === provider &&
                    held !== undefined &&
                    Redacted.value(held) === Redacted.value(refused)
                );
            };

            /**
             * Asks the session's credentials provider for new credentials after its token was
             * refused, and signs in with them, without the refused token. A provider that fails, or a
             * sign-in that does, leaves the refusal as it was: neither is the call's error. It
             * answers the token it installed, or nothing.
             */
            const renewOnce = (
                session: SessionKey,
                refused: AccessToken,
            ): Effect.Effect<AccessToken | undefined> =>
                Effect.gen(function* () {
                    // Asked when the 401 came, not when the call was made: a session the caller
                    // signed in itself has no provider here, so it is never signed in as the
                    // provider (N01). The ledger is the one owner of that mark.
                    const provider = ledger.providerOf(session);
                    if (provider === undefined) return undefined;
                    // The provider's wait, and the sign-in after it, are under the deadline of the
                    // call that leads the renewal: `send` bounds the whole of it.
                    const credentials = yield* Effect.option(provider);
                    if (credentials._tag === "None") return undefined;
                    // The renewal is bound to the identity it started for: if the caller signed
                    // the session in, out or over to another provider while the provider was
                    // asked, the renewal is dropped and the refused call is not sent again.
                    if (!stillFor(session, provider, refused)) return undefined;
                    // What the provider gave (`ProvidedAuth`): no authentication renews
                    // nothing; a token is installed as it is, since HTTP sends it with each call;
                    // credentials are signed in with.
                    const provided = providedCall(credentials.value);
                    if (provided === undefined) return undefined;
                    let tokens: Tokens | undefined;
                    if (provided.method === "authenticate") {
                        tokens = { access: provided.token, refresh: undefined };
                    } else {
                        const signin: RpcRequest = {
                            method: "signin",
                            params: provided.params,
                            ...(session === undefined ? {} : { session }),
                        };
                        const view = ledger.view(session);
                        const exit = yield* Effect.exit(http.request(signin, withoutToken(view)));
                        // The provider's own sign-in: its tokens are kept, and it does not make
                        // the session the caller's, as `observe` would (decision 24).
                        tokens = Exit.isSuccess(exit) ? tokensOf(exit.value) : undefined;
                    }
                    // Checked again in the same turn as the tokens are installed: a sign-in the
                    // caller completed while this one was in flight is never overwritten.
                    if (tokens === undefined || !stillFor(session, provider, refused)) {
                        return undefined;
                    }
                    if (Redacted.value(tokens.access) === Redacted.value(refused)) return undefined;
                    ledger.authenticated(session, tokens);
                    PubSub.publishUnsafe(renewals, {
                        session,
                        authentication: "credentials",
                        refusals: [],
                        access: tokens.access,
                        refresh: tokens.refresh,
                    });
                    return tokens.access;
                });

            /** How a shared renewal ended, for the calls that waited on it. */
            type Renewal =
                | { readonly kind: "renewed"; readonly token: AccessToken | undefined }
                | { readonly kind: "interrupted" };

            /** Whether the session still holds the renewed token, as its provider's. */
            const renewedStill = (
                session: SessionKey,
                renewed: AccessToken | undefined,
            ): boolean => {
                const held = ledger.view(session)?.access;
                return (
                    renewed !== undefined &&
                    held !== undefined &&
                    ledger.providerOf(session) !== undefined &&
                    Redacted.value(held) === Redacted.value(renewed)
                );
            };

            /**
             * One renewal for each session and refused token, shared by every call that the same
             * token was refused for: concurrent 401s ask the provider once, as 2.2.2's shared
             * renewal does. A call whose token was already replaced is sent again at once.
             */
            const renewing = new Map<
                SessionKey,
                {
                    readonly refused: string;
                    readonly done: Deferred.Deferred<Renewal>;
                }
            >();
            const renew = (
                session: SessionKey,
                refused: AccessToken,
            ): Effect.Effect<AccessToken | undefined> =>
                Effect.suspend((): Effect.Effect<AccessToken | undefined> => {
                    const token = Redacted.value(refused);
                    const held = ledger.view(session)?.access;
                    if (held !== undefined && Redacted.value(held) !== token) {
                        // Renewed by another call since this one was sent, and the session is
                        // still the provider's: the call goes again with the new token.
                        return Effect.succeed(
                            ledger.providerOf(session) === undefined ? undefined : held,
                        );
                    }
                    const running = renewing.get(session);
                    if (running !== undefined && running.refused === token) {
                        // A leader that was interrupted, by its own deadline or its caller,
                        // renewed nothing: a waiter takes the renewal over under its own.
                        return Effect.flatMap(Deferred.await(running.done), (renewal) =>
                            renewal.kind === "interrupted"
                                ? renew(session, refused)
                                : Effect.succeed(renewal.token),
                        );
                    }
                    const done = Deferred.makeUnsafe<Renewal>();
                    renewing.set(session, { refused: token, done });
                    return Effect.onExit(renewOnce(session, refused), (exit) =>
                        Effect.sync(() => {
                            if (renewing.get(session)?.done === done) renewing.delete(session);
                            Deferred.doneUnsafe(
                                done,
                                Exit.succeed<Renewal>(
                                    Exit.isSuccess(exit)
                                        ? { kind: "renewed", token: exit.value }
                                        : { kind: "interrupted" },
                                ),
                            );
                        }),
                    );
                });

            /**
             * One call, one `fetch`, told to the ledger as it ends. The server answers 401 to a
             * token it does not accept before it runs anything, so that one refusal is known not
             * to have been applied: a call that carried a token is sent again, once, with a new
             * one from the session's credentials provider (`internal/http.ts:271-288` of 2.2.2).
             * A call that authenticates is its own answer and is never sent again.
             */
            const send = (call: Call): Effect.Effect<unknown, RequestFailure> => {
                // HTTP carries no transaction: the layer grants no `Capability.Transactions`, so
                // only a caller of `request` itself can name one. Such a call is refused unsent,
                // never sent outside its transaction.
                if (call.transaction !== undefined) {
                    return Effect.fail(
                        new SurrealEncodeError({
                            path: "txn",
                            cause: "the HTTP transport carries no transaction",
                        }),
                    );
                }
                const rpc: RpcRequest = {
                    method: call.method,
                    params: call.params,
                    ...(call.session === undefined ? {} : { session: call.session }),
                };
                // HTTP's health check is its own endpoint, asked with no credential, as 2.2.2's
                // `health` asks it (`engine/http.ts:128-130`): a `ping` is answered by it.
                // The call's own deadline, when it has one, replaces the layer's (ruling 12).
                const deadline = call.timeout ?? options.requestTimeout;
                if (rpc.method === "ping") return http.healthWithin(deadline);

                // Whether a request that may be run is out: the first one until its 401 came,
                // and the replay. It says what a timeout of the whole exchange reports.
                let mayRun = false;
                const once = (): Effect.Effect<unknown, HttpCallError> =>
                    Effect.suspend(() => {
                        // `fetch` is called in this turn: no deadline can fall between.
                        mayRun = true;
                        // A call that authenticates carries its own credential, and is sent
                        // without the session's bearer: an expired one would have it refused.
                        const view = ledger.view(call.session);
                        return http.request(
                            rpc,
                            authenticates(rpc.method)
                                ? sessionOf(
                                      view === undefined ? view : { ...view, access: undefined },
                                  )
                                : sessionOf(view),
                        );
                    });
                const refusedOnce = (): Effect.Effect<unknown, HttpCallError> =>
                    Effect.tapError(once(), (error) =>
                        Effect.sync(() => {
                            if (error._tag === "SurrealHttpError" && error.status === 401) {
                                mayRun = false;
                            }
                        }),
                    );
                // One deadline covers the call, a 401 renewal it leads or waits for, and the
                // replay: nothing of it is waited for past the call's limit.
                const within = (
                    exchange: Effect.Effect<unknown, HttpCallError>,
                ): Effect.Effect<unknown, HttpCallError> =>
                    deadline === undefined
                        ? exchange
                        : Effect.timeoutOrElse(exchange, {
                              duration: deadline,
                              orElse: () =>
                                  Effect.fail(
                                      mayRun
                                          ? new SurrealTimeoutError({ sent: true })
                                          : new SurrealTimeoutError({ sent: false }),
                                  ),
                          });
                return Effect.onExit(
                    within(
                        Effect.suspend(() => {
                            const refused = ledger.view(call.session)?.access;
                            if (refused === undefined || authenticates(rpc.method)) return once();
                            return Effect.catch(
                                refusedOnce(),
                                (error): Effect.Effect<unknown, HttpCallError> =>
                                    error._tag === "SurrealHttpError" && error.status === 401
                                        ? Effect.flatMap(renew(call.session, refused), (renewed) =>
                                              // Replayed only under the renewed token, and only
                                              // while the session still is the provider's.
                                              renewedStill(call.session, renewed)
                                                  ? once()
                                                  : Effect.fail(error),
                                          )
                                        : Effect.fail(error),
                            );
                        }),
                    ),
                    (exit) => Effect.sync(() => ledger.observe(rpc, deliveredOf(exit))),
                );
            };

            /**
             * Closing the layer's scope ends dispatch (decision 22): a call made after it fails at
             * once, unsent, and a call in flight is ended, its `fetch` aborted, with
             * `SurrealCallTerminatedError` `closed`, as the WebSocket transport ends its own.
             */
            let closed = false;
            const closing = Deferred.makeUnsafe<void>();
            type Owned<A, E> = Effect.Effect<
                A,
                E | SurrealConnectionUnavailableError | SurrealCallTerminatedError
            >;
            const owned = <A, E>(method: RpcRequest["method"], call: Effect.Effect<A, E>) =>
                Effect.suspend(
                    (): Owned<A, E> =>
                        closed
                            ? Effect.fail(
                                  new SurrealConnectionUnavailableError({ reason: "closed" }),
                              )
                            : Effect.raceFirst(
                                  call,
                                  Effect.andThen(
                                      Deferred.await(closing),
                                      Effect.fail(
                                          new SurrealCallTerminatedError({
                                              method,
                                              reason: "closed",
                                          }),
                                      ),
                                  ),
                              ),
                );

            // A call is sent in the turn it runs, so its check is made then, before the `fetch`.
            function request(
                call: CheckedCall,
            ): Effect.Effect<unknown, RequestFailure | SurrealUsageError>;
            function request(call: Call): Effect.Effect<unknown, RequestFailure>;
            function request(
                call: Call | CheckedCall,
            ): Effect.Effect<unknown, RequestFailure | SurrealUsageError> {
                if (!("recheck" in call)) {
                    return traced("http", call.method, owned(call.method, send(call)));
                }
                const recheck = call.recheck;
                return traced(
                    "http",
                    call.method,
                    owned(
                        call.method,
                        Effect.suspend(
                            (): Effect.Effect<unknown, RequestFailure | SurrealUsageError> => {
                                const refused = recheck();
                                return refused === undefined ? send(call) : Effect.fail(refused);
                            },
                        ),
                    ),
                );
            }

            const check = Effect.gen(function* () {
                // The check takes the call's timeout: a server that accepts and never answers
                // fails `ready` instead of keeping it waiting (F15).
                const reported = yield* Effect.mapError(
                    owned("version", http.request({ method: "version" }, {}, timeout)),
                    (cause) => new SurrealConnectError({ attempts: 1, cause }),
                );
                if (typeof reported !== "string") {
                    return yield* Effect.fail(
                        new SurrealConnectError({ attempts: 1, cause: { version: reported } }),
                    );
                }
                if (checkVersion && !isVersionSupported(reported)) {
                    return yield* Effect.fail(
                        new SurrealUnsupportedVersionError({
                            version: reported,
                            minimum: MINIMUM_VERSION,
                            maximum: MAXIMUM_VERSION,
                        }),
                    );
                }
                version = reported;
            });
            yield* Effect.forkScoped(
                Effect.matchEffect(check, {
                    onFailure: (failure) =>
                        Effect.andThen(
                            Effect.sync(() => Deferred.doneUnsafe(started, Exit.fail(failure))),
                            SubscriptionRef.set(status, "closed"),
                        ),
                    onSuccess: () =>
                        Effect.andThen(
                            Effect.sync(() => Deferred.doneUnsafe(started, Exit.void)),
                            SubscriptionRef.set(status, "connected"),
                        ),
                }),
            );
            yield* Effect.addFinalizer(() =>
                Effect.andThen(
                    Effect.sync(() => {
                        closed = true;
                        Deferred.doneUnsafe(closing, Exit.void);
                        Deferred.doneUnsafe(
                            started,
                            Exit.fail(new SurrealConnectError({ attempts: 1, cause: "closed" })),
                        );
                    }),
                    SubscriptionRef.set(status, "closed"),
                ),
            );

            const id = connection();
            const site: EndpointSite = {
                fetch: http.fetch,
                url,
                requestTimeout: options.requestTimeout,
                session: (made) => sessionOf(ledger.view(made.session)),
                closed: () => closed,
                closing: Deferred.await(closing),
                ownFetch: options.fetch === undefined,
            };
            /**
             * A request to an endpoint whose token the server refused with 401 is sent once more
             * with a token renewed through the session's credentials provider, as 2.2.2's
             * `fetchSurreal` sends it (`internal/http.ts:271-288`): a 401 of an import or an export
             * comes before the server runs anything. An API's own 401 (`ownAnswer`) is its answer:
             * its handler ran, so it is never sent again. A body that is a stream is never sent
             * again, since what was read of it cannot be. The request, the renewal and the resend
             * share one deadline, set when the request starts (decision 19).
             */
            const askRenewing = (
                endpoint: EndpointRequest,
            ): Effect.Effect<EndpointAnswer, EndpointFailure> =>
                Effect.suspend(() => {
                    const refused = ledger.view(endpoint.session)?.access;
                    const limit = endpoint.timeout ?? options.requestTimeout;
                    return Effect.flatMap(Clock.currentTimeMillis, (began) =>
                        Effect.flatMap(askEndpoint(site, endpoint), (answer) => {
                            if (
                                answer.status !== 401 ||
                                endpoint.ownAnswer === true ||
                                refused === undefined ||
                                endpoint.body instanceof ReadableStream
                            ) {
                                return Effect.succeed(answer);
                            }
                            const renewal = renew(endpoint.session, refused);
                            return Effect.flatMap(leftOf(limit, began), (left) =>
                                Effect.flatMap(
                                    left === undefined
                                        ? renewal
                                        : Effect.timeoutOrElse(renewal, {
                                              duration: left,
                                              orElse: () => Effect.succeed(undefined),
                                          }),
                                    (renewed) =>
                                        renewedStill(endpoint.session, renewed)
                                            ? Effect.flatMap(leftOf(limit, began), (rest) =>
                                                  askEndpoint(
                                                      site,
                                                      rest === undefined
                                                          ? endpoint
                                                          : { ...endpoint, timeout: rest },
                                                  ),
                                              )
                                            : Effect.succeed(answer),
                                ),
                            );
                        }),
                    );
                });
            const endpoints: EndpointsShape = {
                capability: "endpoints",
                connection: id,
                request: (endpoint) => askRenewing(endpoint),
                stream: renewingStream({
                    stream: (endpoint) => streamEndpoint(site, endpoint),
                    renew: (session, refused) =>
                        Effect.map(renew(session, refused), (renewed) =>
                            renewedStill(session, renewed),
                        ),
                    view: (session) => ledger.view(session),
                    requestTimeout: options.requestTimeout,
                }),
            };
            const transport: BatchTransport = {
                [batchVersion]: () => version,
                connection: id,
                request,
                copy: http.copy,
                session: watched.session,
                supports: (feature) => version !== undefined && supports(version, feature),
                status: {
                    current: SubscriptionRef.get(status),
                    changes: SubscriptionRef.changes(status),
                },
                ready: Deferred.await(started),
                // The limit of `withRequestTimeout` around the caller, else the configured one.
                health: owned(
                    "ping",
                    Effect.flatMap(limitOf(options.requestTimeout), http.healthWithin),
                ),
                credentials: (session, provider) =>
                    Effect.sync(() => ledger.provide(session, provider)),
                restores: Stream.fromPubSub(renewals),
            };
            return Context.make(SurrealTransport, transport).pipe(
                Context.add(Capability.Endpoints, endpoints),
                Context.add(Capability.Transfer, {
                    capability: "transfer",
                    connection: id,
                    via: { kind: "endpoints", endpoints },
                }),
            );
        }),
    );

/** The HTTP transport (decision 15). */
export const HttpTransport: HttpTransportShape = Object.freeze({ layer });

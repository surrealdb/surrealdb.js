/**
 * The `SurrealClient` service: a 2.x connection and the session calls run on, with the layers
 * which provide it and the operations which use it.
 *
 * @module
 */
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Sdk from "surrealdb";
import { Surreal } from "surrealdb";
import {
    DecodeError,
    type FromSdkOptions,
    fromSdk,
    fromSdkError,
    LiveQueryError,
    SurrealError,
    UnsupportedError,
} from "./SurrealError";

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

/** A 2.x connection, and the session that calls run on: its default one, or `withSession`'s */
export interface Service {
    readonly connection: Sdk.Surreal;
    readonly session: Sdk.SurrealSession;
}

/** The `SurrealClient` service */
export class SurrealClient extends Context.Service<SurrealClient, Service>()(
    "@surrealdb/effect/SurrealClient",
) {}

interface OpenTransaction {
    readonly session: Sdk.SurrealSession;
    readonly transaction: Sdk.SurrealTransaction;
    open: boolean;
}

/**
 * The interactive transaction open in this fiber, if any. `request` reads it each time a call
 * runs, so a call goes to the transaction whichever Effect made it.
 */
export const CurrentTransaction = Context.Reference<OpenTransaction | undefined>(
    "@surrealdb/effect/CurrentTransaction",
    { defaultValue: () => undefined },
);

/** Runs `effect` outside the current transaction, as `Context.omit(sql.transactionService)` does */
export const withoutTransaction = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => Effect.provideService(effect, CurrentTransaction, undefined);

const openTransactionOf = (session: Sdk.SurrealSession) =>
    Effect.map(CurrentTransaction, (current) =>
        current && current.session === session ? current : undefined,
    );

/**
 * Where a query runs: the open transaction of the current session, or the session. `session` is
 * the session either way, for the span's attributes.
 */
const currentTarget = Effect.gen(function* () {
    const { session } = yield* SurrealClient;
    const tx = yield* openTransactionOf(session);
    if (!tx) return { session, runOn: session as Sdk.SurrealSession | Sdk.SurrealTransaction };
    if (!tx.open) {
        return yield* Effect.die(
            new Error(
                "A call ran in a transaction which has ended, from a fiber which outlived it",
            ),
        );
    }
    return { session, runOn: tx.transaction as Sdk.SurrealSession | Sdk.SurrealTransaction };
});

/**
 * Dies when the current session has an open transaction: `what` would act on the session outside
 * it, or nest a transaction, which 2.x cannot do.
 */
const refuseInTransaction = (session: Sdk.SurrealSession, what: string) =>
    Effect.gen(function* () {
        if (yield* openTransactionOf(session)) {
            return yield* Effect.die(new Error(`${what} cannot run inside a transaction`));
        }
    });

/** Reads a field of a session, which 2.x refuses to answer before the connection exists */
const readSafely = (read: () => string | undefined): string | undefined => {
    try {
        return read();
    } catch {
        return undefined;
    }
};

const attributes = (session: Sdk.SurrealSession) => ({
    "db.system.name": "surrealdb",
    "db.namespace": readSafely(() => session.namespace),
    "db.surrealdb.database": readSafely(() => session.database),
});

/** The span name of a 2.x builder, from the `operation` it names */
const spanName = (builder: unknown): string => {
    const operation =
        typeof builder === "object" && builder !== null && "operation" in builder
            ? builder.operation
            : undefined;
    return typeof operation === "string" ? `surrealdb.${operation}` : "surrealdb.request";
};

/**
 * Runs a 2.x call, abandoning it through its signal when the fiber is interrupted. The call is
 * made each time the Effect runs, so `Effect.retry` sends it again.
 */
const run = <A>(
    make: (signal: AbortSignal) => PromiseLike<A>,
    span: string | ((call: PromiseLike<A>) => string),
    session: Sdk.SurrealSession,
    context: FromSdkOptions = {},
): Effect.Effect<A, SurrealError> =>
    Effect.suspend(() => {
        const controller = new AbortController();
        const call = make(controller.signal);
        const name = typeof span === "string" ? span : span(call);

        return Effect.tryPromise({ try: () => call, catch: (error) => error }).pipe(
            Effect.onInterrupt(() => Effect.sync(() => controller.abort())),
            Effect.catch(fromSdk(context)),
            Effect.withSpan(name, { attributes: attributes(session) }),
        );
    });

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

const decodeError = (cause: Schema.SchemaError) =>
    new SurrealError({ reason: new DecodeError({ cause, message: cause.message }) });

/** Decodes one value with a Schema, failing with reason `DecodeError` */
const decodeWith =
    <S extends Schema.Top>(schema: S) =>
    (value: unknown): Effect.Effect<S["Type"], SurrealError, S["DecodingServices"]> =>
        Schema.decodeUnknownEffect(schema)(value).pipe(Effect.mapError(decodeError));

/** Decodes an answer with an Effect Schema, failing with reason `DecodeError` */
export const decode =
    <S extends Schema.Top>(schema: S) =>
    <E, R>(
        self: Effect.Effect<unknown, E, R>,
    ): Effect.Effect<S["Type"], E | SurrealError, R | S["DecodingServices"]> =>
        Effect.flatMap(self, decodeWith(schema));

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/** Options of {@link request} */
export interface RequestOptions<S extends Schema.Top = never> {
    /** The span's name. Defaults to `surrealdb.<operation>`, as the 2.x builder names it */
    readonly span?: string;
    /** Decodes the answer, which is `unknown` without it */
    readonly schema?: S;
}

/**
 * Runs a 2.x call on the current session, or on its open transaction, and answers what the server
 * answered: `unknown`, or what `schema` decodes it to.
 *
 * `f` is given a 2.x `withSignal()` view, so interrupting the fiber abandons the call. The whole
 * builder API works, and new builder methods need no release of this package.
 *
 * ```ts
 * const people = yield* SurrealClient.request(
 *     (db) => db.select(new Table("person")).where(eq("active", true)).limit(10),
 *     { schema: Schema.Array(Person) },
 * );
 * ```
 */
export function request(
    f: (db: Sdk.SurrealQueryable) => PromiseLike<unknown>,
    options?: RequestOptions,
): Effect.Effect<unknown, SurrealError, SurrealClient>;
export function request<S extends Schema.Top>(
    f: (db: Sdk.SurrealQueryable) => PromiseLike<unknown>,
    options: RequestOptions<S> & { readonly schema: S },
): Effect.Effect<S["Type"], SurrealError, SurrealClient | S["DecodingServices"]>;
export function request(
    f: (db: Sdk.SurrealQueryable) => PromiseLike<unknown>,
    options: RequestOptions<Schema.Top> = {},
): Effect.Effect<unknown, SurrealError, unknown> {
    const call = Effect.gen(function* () {
        const { session, runOn } = yield* currentTarget;
        return yield* run(
            (signal) => f(runOn.withSignal(signal)),
            options.span ?? spanName,
            session,
        );
    });

    return options.schema ? decode(options.schema)(call) : call;
}

/** Options of {@link stream} */
export interface StreamOptions<S extends Schema.Top = never> {
    /** Decodes each element, which is `unknown` without it */
    readonly schema?: S;
}

/**
 * A streamed 2.x result as a Stream: `.rows()`, `.statements()` or `.stream()` of a builder.
 * Leaving the Stream abandons the query.
 */
export function stream(
    f: (db: Sdk.SurrealQueryable) => AsyncIterable<unknown>,
    options?: StreamOptions,
): Stream.Stream<unknown, SurrealError, SurrealClient>;
export function stream<S extends Schema.Top>(
    f: (db: Sdk.SurrealQueryable) => AsyncIterable<unknown>,
    options: StreamOptions<S> & { readonly schema: S },
): Stream.Stream<S["Type"], SurrealError, SurrealClient | S["DecodingServices"]>;
export function stream(
    f: (db: Sdk.SurrealQueryable) => AsyncIterable<unknown>,
    options: StreamOptions<Schema.Top> = {},
): Stream.Stream<unknown, SurrealError, unknown> {
    const elements = Stream.unwrap(
        Effect.gen(function* () {
            const { runOn } = yield* currentTarget;
            const controller = yield* abortOnRelease;
            const iterable = f(runOn.withSignal(controller.signal));
            return Stream.fromAsyncIterable(iterable, (error) => error).pipe(
                Stream.catch((error) => Stream.fromEffect(fromSdk()(error))),
            );
        }),
    );

    const schema = options.schema;
    return schema ? Stream.mapEffect(elements, (element) => decodeWith(schema)(element)) : elements;
}

const abortOnRelease = Effect.acquireRelease(
    Effect.sync(() => new AbortController()),
    (controller) => Effect.sync(() => controller.abort()),
);

// ---------------------------------------------------------------------------
// Live queries
// ---------------------------------------------------------------------------

/** A 2.x live query builder: `db.live(...)` or `db.liveOf(...)` */
export interface LiveRequest extends PromiseLike<Sdk.LiveSubscription<unknown>> {
    buffer(capacity: number, onOverflow?: Sdk.LiveOverflow): LiveRequest;
}

/** A notification of a change to a record */
export type LiveChange<A> = Extract<Sdk.LiveMessage<A>, { action: "CREATE" | "UPDATE" | "DELETE" }>;

/** Marks that the live query was registered again after a reconnect, so changes may have been missed */
export interface Resubscribed {
    readonly action: "RESUBSCRIBED";
}

/** Options of {@link live} */
export interface LiveOptions<S extends Schema.Top = never> {
    /**
     * Bounds the notifications held for a reader which falls behind: past `capacity`, drop the
     * oldest, or with `"error"` fail the Stream with reason `LiveQueryError` once it has read what
     * was held. Without it, a slow reader holds every notification it has not read.
     */
    readonly buffer?: Sdk.LiveBufferOptions;
    /**
     * What to do when a reconnect registers the live query again, which can miss changes:
     * carry on (`"continue"`, the default), emit a {@link Resubscribed} marker (`"mark"`), or fail
     * the Stream with reason `LiveQueryError` (`"fail"`).
     */
    readonly resubscribe?: "continue" | "mark" | "fail";
    /** Decodes the `value` of each change, which is `unknown` without it */
    readonly schema?: S;
}

type LiveElement<A, O> = O extends { readonly resubscribe: "mark" }
    ? LiveChange<A> | Resubscribed
    : LiveChange<A>;

/**
 * A live query as a Stream of changes.
 *
 * The subscription is read from the moment it is registered, so no notification is lost; leaving
 * or interrupting the Stream kills the live query on the server; a `KILLED` notification ends it.
 *
 * ```ts
 * yield* SurrealClient.live((db) => db.live(new Table("person")), { schema: Person }).pipe(
 *     Stream.runForEach((change) => Effect.log(change.action, change.value.name)),
 * );
 * ```
 */
export function live<
    S extends Schema.Top,
    const O extends Omit<LiveOptions, "schema"> = Omit<LiveOptions, "schema">,
>(
    f: (db: Sdk.SurrealQueryable) => LiveRequest,
    options: O & { readonly schema: S },
): Stream.Stream<LiveElement<S["Type"], O>, SurrealError, SurrealClient | S["DecodingServices"]>;
export function live<const O extends Omit<LiveOptions, "schema"> = Omit<LiveOptions, "schema">>(
    f: (db: Sdk.SurrealQueryable) => LiveRequest,
    options?: O,
): Stream.Stream<LiveElement<unknown, O>, SurrealError, SurrealClient>;
export function live(
    f: (db: Sdk.SurrealQueryable) => LiveRequest,
    options: LiveOptions<Schema.Top> = {},
): Stream.Stream<LiveChange<unknown> | Resubscribed, SurrealError, unknown> {
    const { buffer, resubscribe = "continue", schema } = options;

    const events = Stream.callback<LiveChange<unknown> | Resubscribed, SurrealError, SurrealClient>(
        (queue) =>
            Effect.gen(function* () {
                const { session, runOn } = yield* currentTarget;
                const controller = yield* abortOnRelease;

                const subscription = yield* Effect.acquireRelease(
                    run(
                        (signal) => {
                            const builder = f(runOn.withSignal(controller.signal));
                            const bounded = buffer
                                ? builder.buffer(buffer.capacity, buffer.onOverflow)
                                : builder;
                            signal.addEventListener("abort", () => controller.abort(), {
                                once: true,
                            });
                            return bounded;
                        },
                        "surrealdb.live",
                        session,
                    ),
                    (subscription) =>
                        Effect.tryPromise(() => subscription.kill()).pipe(Effect.ignore),
                );

                // Read at once, before anything else can run, so nothing arrives unread
                const iterator = subscription[Symbol.asyncIterator]();

                if (resubscribe !== "continue") {
                    yield* Effect.acquireRelease(
                        Effect.sync(() =>
                            subscription.onResubscribe(() => {
                                if (resubscribe === "mark") {
                                    // Waits for room, rather than being dropped from a full buffer
                                    Effect.runFork(Queue.offer(queue, { action: "RESUBSCRIBED" }));
                                } else {
                                    Effect.runFork(Queue.fail(queue, resubscribed()));
                                }
                            }),
                        ),
                        (stop) => Effect.sync(stop),
                    );
                }

                yield* Effect.forkScoped(
                    Effect.gen(function* () {
                        while (true) {
                            const next = yield* Effect.tryPromise({
                                try: () => iterator.next(),
                                catch: (error) => error,
                            }).pipe(Effect.catch(fromSdk()));

                            if (next.done || next.value.action === "KILLED") {
                                return yield* Queue.end(queue);
                            }

                            yield* Queue.offer(queue, next.value);
                        }
                    }).pipe(Effect.catch((error) => Queue.fail(queue, error))),
                );
            }),
        // Bounded, a slow reader holds the pump back, so that what it has not read waits in the
        // 2.x subscription, whose buffer decides what overflows
        buffer ? { bufferSize: 1, strategy: "suspend" } : undefined,
    );

    if (!schema) return events;

    return Stream.mapEffect(
        events,
        (event): Effect.Effect<LiveChange<unknown> | Resubscribed, SurrealError, unknown> =>
            event.action === "RESUBSCRIBED"
                ? Effect.succeed(event)
                : decodeWith(schema)(event.value).pipe(
                      Effect.map((value) => ({ ...event, value })),
                  ),
    );
}

/** Ends a live Stream with `resubscribe: "fail"` when a reconnect registered the query again */
const resubscribed = () =>
    new SurrealError({
        reason: new LiveQueryError({
            cause: undefined,
            message:
                "The live query was registered again after a reconnect, and may have missed changes",
        }),
    });

// ---------------------------------------------------------------------------
// Session calls
// ---------------------------------------------------------------------------

/**
 * Calls which change the session: never inside a transaction, and run to their end even when
 * interrupted, as 2.x leaves them out of `withSignal` so that their outcome is never in doubt.
 */
const sessionCall = <A>(
    name: string,
    f: (session: Sdk.SurrealSession) => PromiseLike<A>,
    context: FromSdkOptions = {},
): Effect.Effect<A, SurrealError, SurrealClient> =>
    Effect.gen(function* () {
        const { session } = yield* SurrealClient;
        yield* refuseInTransaction(session, name);
        return yield* Effect.uninterruptible(
            run(() => f(session), `surrealdb.${name}`, session, context),
        );
    });

/**
 * Signs the current session in. A refused credential is reason `AuthenticationError` on SurrealDB
 * 3.0 and later; 2.x does not say an error is one, so there it is the `ServerError` it reported.
 */
export const signin = (auth: Sdk.AnyAuth): Effect.Effect<Sdk.Tokens, SurrealError, SurrealClient> =>
    sessionCall("signin", (s) => s.signin(auth), { auth: true });

/** Signs a record user up. A refused credential is reason `AuthenticationError` */
export const signup = (
    auth: Sdk.AccessRecordAuth,
): Effect.Effect<Sdk.Tokens, SurrealError, SurrealClient> =>
    sessionCall("signup", (s) => s.signup(auth), { auth: true });

/** Authenticates the current session with a token. A refused token is reason `AuthenticationError` */
export const authenticate = (
    token: Sdk.Token | Sdk.Tokens,
): Effect.Effect<Sdk.Tokens, SurrealError, SurrealClient> =>
    sessionCall("authenticate", (s) => s.authenticate(token), { auth: true });

/** Signs the current session out */
export const invalidate: Effect.Effect<void, SurrealError, SurrealClient> = sessionCall(
    "invalidate",
    (s) => s.invalidate(),
);

/** Selects the namespace and database of the current session */
export const use = (
    what: Sdk.Nullable<Sdk.NamespaceDatabase>,
): Effect.Effect<Sdk.NamespaceDatabase, SurrealError, SurrealClient> =>
    sessionCall("use", (s) => s.use(what));

/** Sets a variable of the current session */
export const set = (
    name: string,
    value: unknown,
): Effect.Effect<void, SurrealError, SurrealClient> =>
    sessionCall("set", (s) => s.set(name, value));

/** Removes a variable of the current session */
export const unset = (name: string): Effect.Effect<void, SurrealError, SurrealClient> =>
    sessionCall("unset", (s) => s.unset(name));

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

/**
 * Runs queries atomically in one request: the 2.x batch `transaction([...])`. Works over HTTP.
 * Answers one `unknown` result per query.
 */
export const transaction = (
    queries: ReadonlyArray<Sdk.QueryLike>,
): Effect.Effect<ReadonlyArray<unknown>, SurrealError, SurrealClient> =>
    Effect.gen(function* () {
        const { session } = yield* SurrealClient;
        yield* refuseInTransaction(session, "transaction([...])");
        return yield* run(
            (signal) => session.withSignal(signal).transaction([...queries]),
            "surrealdb.transaction",
            session,
        );
    });

/**
 * Runs `body` in an interactive transaction of the current session.
 *
 * Calls made through `request`, `stream` and `live` while it runs go to the transaction, whichever
 * Effect made them. It commits when `body` succeeds, uninterruptibly, and cancels when `body`
 * fails or is interrupted. To retry a conflict, wrap it in
 * `Effect.retry({ while: (error) => error.isRetryable })`: each attempt is a new transaction.
 *
 * Needs a WebSocket or embedded engine and a 3.0+ server; elsewhere it fails with reason
 * `UnsupportedError` before anything is sent.
 */
export const withTransaction = <A, E, R>(
    body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SurrealError, R | SurrealClient> =>
    Effect.gen(function* () {
        const { session } = yield* SurrealClient;
        yield* refuseInTransaction(session, "withTransaction");
        return yield* Effect.acquireUseRelease(
            run(
                (signal) => session.withSignal(signal).beginTransaction(),
                "surrealdb.begin",
                session,
            ),
            (transaction) => {
                const state: OpenTransaction = { session, transaction, open: true };
                return body.pipe(
                    Effect.provideService(CurrentTransaction, state),
                    Effect.tap(() =>
                        Effect.uninterruptible(
                            run(() => transaction.commit(), "surrealdb.commit", session),
                        ),
                    ),
                    Effect.ensuring(
                        Effect.sync(() => {
                            state.open = false;
                        }),
                    ),
                );
            },
            (transaction, exit) =>
                Exit.isSuccess(exit)
                    ? Effect.void
                    : run(() => transaction.cancel(), "surrealdb.cancel", session).pipe(
                          Effect.ignore,
                      ),
        );
    }).pipe(Effect.withSpan("surrealdb.withTransaction"));

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/**
 * Runs `body` on a new session of the connection, then closes it.
 *
 * A new session starts unauthenticated, with no namespace or database. With `fork: true` it is a
 * copy of the current session instead: its credentials, namespace, database and variables.
 */
export const withSession = <A, E, R>(
    body: Effect.Effect<A, E, R>,
    options: { readonly fork?: boolean } = {},
): Effect.Effect<A, E | SurrealError, R | SurrealClient> =>
    Effect.gen(function* () {
        const { connection, session } = yield* SurrealClient;
        return yield* Effect.acquireUseRelease(
            run(
                () => (options.fork ? session.forkSession() : connection.newSession()),
                options.fork ? "surrealdb.forkSession" : "surrealdb.newSession",
                session,
            ),
            (child) =>
                body.pipe(
                    Effect.provideService(SurrealClient, { connection, session: child }),
                    withoutTransaction,
                ),
            (child) =>
                run(() => child.closeSession(), "surrealdb.closeSession", session).pipe(
                    Effect.ignore,
                ),
        );
    });

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

const STATUS_EVENTS = ["connecting", "connected", "reconnecting", "disconnected"] as const;

/** Runs `subscribe` while the Stream reads, and calls each stop it returns when it ends */
const subscribed = (subscribe: () => ReadonlyArray<() => void>) =>
    Effect.acquireRelease(Effect.sync(subscribe), (stops) =>
        Effect.sync(() => stops.forEach((stop) => stop())),
    );

/** The status of the connection: the current one, then each change */
export const status: Stream.Stream<Sdk.ConnectionStatus, never, SurrealClient> = Stream.unwrap(
    Effect.map(SurrealClient, ({ connection }) =>
        Stream.callback<Sdk.ConnectionStatus>((queue) =>
            subscribed(() => {
                Queue.offerUnsafe(queue, connection.status);
                return STATUS_EVENTS.map((event) =>
                    connection.subscribe(event, () => Queue.offerUnsafe(queue, connection.status)),
                );
            }),
        ).pipe(Stream.changes),
    ),
);

/** An event of the client */
export type SurrealEvent =
    | { readonly _tag: "Auth"; readonly tokens: Sdk.Tokens | null }
    | {
          readonly _tag: "Using";
          readonly namespace: string | null;
          readonly database: string | null;
      }
    | {
          readonly _tag: "Error";
          /** A `SurrealError`, or the 2.x error itself when it is a programming error */
          readonly error: SurrealError | Error;
      };

/**
 * The current session's `auth` and `using` events, and the connection's `error` events. A failure
 * to renew the session's token arrives only here, as reason `AuthenticationError`.
 */
export const events: Stream.Stream<SurrealEvent, never, SurrealClient> = Stream.unwrap(
    Effect.map(SurrealClient, ({ connection, session }) =>
        Stream.callback<SurrealEvent>((queue) =>
            subscribed(() => [
                session.subscribe("auth", (tokens) =>
                    Queue.offerUnsafe(queue, { _tag: "Auth", tokens }),
                ),
                session.subscribe("using", (using) =>
                    Queue.offerUnsafe(queue, {
                        _tag: "Using",
                        namespace: using.namespace ?? null,
                        database: using.database ?? null,
                    }),
                ),
                connection.subscribe("error", (error) =>
                    Queue.offerUnsafe(queue, {
                        _tag: "Error",
                        error: fromSdkError(error) ?? error,
                    }),
                ),
            ]),
        ),
    ),
);

/**
 * Calls the connection itself, with no session: `health()`, `version()`, `import()`, `export()`.
 * Answers what 2.x types them to answer.
 */
export const connectionRequest = <A>(
    f: (connection: Sdk.Surreal) => PromiseLike<A>,
    options: { readonly span?: string } = {},
): Effect.Effect<A, SurrealError, SurrealClient> =>
    Effect.flatMap(SurrealClient, ({ connection }) =>
        run(() => f(connection), options.span ?? spanName, connection),
    );

/**
 * Imports SurrealQL into the database, as a Stream of how much has been uploaded. The Stream ends
 * when the import is done, and fails with reason `ImportError` when statements of it failed.
 * Leaving the Stream early abandons the import.
 *
 * Progress is reported where 2.x can follow the upload (an HTTP or WebSocket connection, and a
 * stream or a large enough body); elsewhere the Stream ends with nothing in it once it is done.
 */
export const importSql = (
    input: string | Blob | ReadableStream,
): Stream.Stream<Sdk.TransferProgress, SurrealError, SurrealClient> =>
    Stream.unwrap(
        Effect.map(SurrealClient, ({ connection }) =>
            Stream.callback<Sdk.TransferProgress, SurrealError>((queue) =>
                Effect.gen(function* () {
                    yield* run(
                        (signal) =>
                            connection
                                .withSignal(signal)
                                .import(input)
                                .progress((progress) => {
                                    Queue.offerUnsafe(queue, progress);
                                }),
                        "surrealdb.import",
                        connection,
                    );
                    yield* Queue.end(queue);
                }).pipe(Effect.catch((error) => Queue.fail(queue, error))),
            ),
        ),
    );

/**
 * Exports the database as SurrealQL, as a Stream of the bytes of the export as they arrive, so
 * that a large one need not be held in memory. Leaving the Stream early abandons the export.
 */
export const exportSql = (
    options?: Partial<Sdk.SqlExportOptions>,
): Stream.Stream<Uint8Array, SurrealError, SurrealClient> =>
    Stream.unwrap(
        Effect.gen(function* () {
            const { connection } = yield* SurrealClient;
            const controller = yield* abortOnRelease;
            const response = yield* run(
                () => connection.withSignal(controller.signal).export(options).raw(),
                "surrealdb.export",
                connection,
            );
            const body = response.body;

            if (!body) return Stream.empty;

            return Stream.fromReadableStream({
                evaluate: () => body,
                onError: (error) => error,
            }).pipe(Stream.catch((error) => Stream.fromEffect(fromSdk()(error))));
        }),
    );

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

type WithRedacted<T> = {
    [K in keyof T]: T[K] extends string ? T[K] | Redacted.Redacted<string> : T[K];
};

/**
 * Any 2.x credential, with any of its string fields, and any value of its record access
 * `variables`, optionally `Redacted`
 */
export type Credentials = WithRedacted<Sdk.AnyAuth> | Sdk.Token | Redacted.Redacted<string>;

/** Reveals every `Redacted` value, in the credentials and in plain objects inside them */
const revealDeep = (value: unknown): unknown => {
    if (Redacted.isRedacted(value)) return Redacted.value(value);
    if (
        typeof value !== "object" ||
        value === null ||
        Object.getPrototypeOf(value) !== Object.prototype
    ) {
        return value;
    }
    return Object.fromEntries(
        Object.entries(value).map(([key, field]) => [key, revealDeep(field)]),
    );
};

const reveal = (credentials: Credentials): Sdk.AnyAuth | Sdk.Token =>
    revealDeep(credentials) as Sdk.AnyAuth | Sdk.Token;

/** One of the SDK's `Features` */
type Feature = Parameters<Sdk.Surreal["isFeatureSupported"]>[0];

/** Options of {@link layer} */
export interface LayerOptions<E = never, R = never> {
    /** Passed to `new Surreal(driver)`: engines, codecs, WebSocket and fetch implementations */
    readonly driver?: Sdk.DriverOptions;
    /**
     * Passed to `connect(url, connect)`, except `authentication`, which `auth` replaces. The
     * layer always sets `reconnect.resendPending` to `false`, so that a call cut off by a dropped
     * connection fails with reason `ConnectionError` rather than being sent twice.
     */
    readonly connect?: Omit<Sdk.ConnectOptions, "authentication">;
    /**
     * Credentials, worked out each time 2.x asks for them: on connect, on every reconnect, and with
     * `authWhen: "request"`, for each request. It runs with the services the layer was built with,
     * not those of the calling fiber, so per-user identity belongs in `withSession` with `signin`.
     * Its failure reaches callers as reason `AuthenticationError`, stage `resolver`.
     */
    readonly auth?: Effect.Effect<Credentials, E, R>;
    /** When `auth` is worked out @default "connect" */
    readonly authWhen?: "connect" | "request";
    /**
     * Features the program needs, such as `Features.LiveQueries`. They are checked once connected,
     * against both the engine and the server's version, and the layer fails with reason
     * `UnsupportedError` when one is missing, so the program stops at startup rather than at its
     * first call which needs it.
     */
    readonly requires?: ReadonlyArray<Feature>;
}

/** Fails with reason `UnsupportedError` when the connection lacks one of `features` */
const checkFeatures = (connection: Sdk.Surreal, features: ReadonlyArray<Feature>) => {
    const missing = features.filter((feature) => !connection.isFeatureSupported(feature));
    return missing.length === 0
        ? Effect.void
        : Effect.fail(
              new SurrealError({
                  reason: new UnsupportedError({
                      cause: undefined,
                      message: `The connection does not support ${missing.map((feature) => feature.name).join(", ")}`,
                  }),
              }),
          );
};

const safeReconnect = (
    reconnect: Sdk.ConnectOptions["reconnect"],
): Sdk.ConnectOptions["reconnect"] => {
    if (reconnect === false) return false;
    return { ...(typeof reconnect === "object" ? reconnect : {}), resendPending: false };
};

/**
 * Connects to SurrealDB when the layer is built, and closes the connection when its scope ends.
 *
 * ```ts
 * const Db = SurrealClient.layer("ws://127.0.0.1:8000/rpc", {
 *     connect: { namespace: "app", database: "main" },
 *     auth: Effect.succeed({ username: "root", password: Redacted.make("root") }),
 * });
 * ```
 */
export const layer = <E = never, R = never>(
    url: string | URL,
    options: LayerOptions<E, R> = {},
): Layer.Layer<SurrealClient, SurrealError, R> =>
    Layer.effect(SurrealClient)(
        Effect.gen(function* () {
            const context = yield* Effect.context<R>();
            const connection = new Surreal(options.driver);
            const auth = options.auth;
            const resolve = auth
                ? () => Effect.runPromiseWith(context)(Effect.map(auth, reveal))
                : undefined;

            yield* Effect.acquireRelease(
                run(
                    () =>
                        connection.connect(url, {
                            ...options.connect,
                            reconnect: safeReconnect(options.connect?.reconnect),
                            // A request's limit covers its wait for a connection, unless asked not to
                            requestTimeoutIncludesWait:
                                options.connect?.requestTimeoutIncludesWait ?? true,
                            authentication: resolve && {
                                resolve,
                                when: options.authWhen ?? "connect",
                            },
                        } as Sdk.ConnectOptions),
                    "surrealdb.connect",
                    connection,
                ),
                () =>
                    Effect.tryPromise(() => connection.close()).pipe(
                        Effect.catchCause((cause) =>
                            Effect.logWarning("Closing the SurrealDB connection failed", cause),
                        ),
                    ),
            );
            yield* checkFeatures(connection, options.requires ?? []);

            return { connection, session: connection };
        }),
    );

/** The settings {@link layerConfig} reads from `Config` */
export interface ClientConfig {
    readonly url: URL;
    readonly namespace?: string | undefined;
    readonly database?: string | undefined;
    readonly username?: string | undefined;
    readonly password?: Redacted.Redacted<string> | undefined;
}

/**
 * {@link layer}, with its settings read from `Config`, as `PgClient.layerConfig` does. Engines are
 * code rather than configuration, so they are given separately.
 *
 * ```ts
 * const Db = SurrealClient.layerConfig({
 *     url: Config.URL("SURREAL_URL"),
 *     namespace: Config.String("SURREAL_NS"),
 *     database: Config.String("SURREAL_DB"),
 *     username: Config.String("SURREAL_USER"),
 *     password: Config.Redacted("SURREAL_PASS"),
 * });
 * ```
 */
export const layerConfig = (
    config: Config.Wrap<ClientConfig>,
    options: Pick<LayerOptions, "driver" | "requires"> = {},
): Layer.Layer<SurrealClient, SurrealError | Config.ConfigError> =>
    Layer.unwrap(
        Effect.gen(function* () {
            const settings = yield* Config.unwrap(config);
            return layer(settings.url, {
                driver: options.driver,
                requires: options.requires,
                connect: { namespace: settings.namespace, database: settings.database },
                auth:
                    settings.username && settings.password
                        ? Effect.succeed({
                              username: settings.username,
                              password: settings.password,
                          })
                        : undefined,
            });
        }),
    );

/** Wraps a 2.x client the application already made. The layer does not close it */
export const layerFromClient = (connection: Sdk.Surreal): Layer.Layer<SurrealClient> =>
    Layer.succeed(SurrealClient)({ connection, session: connection });

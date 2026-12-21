/**
 * The conformance driver for `surrealdb` 3.0.
 *
 *   bun node_modules/@surrealdb/protocol/conformance/runner/cli.ts \
 *       --driver "bun packages/tests/surrealdb/conformance/driver.ts"
 *
 * The runner starts this process once per scenario and talks to it in JSON lines:
 * `{"id":1,"op":"query","args":{...}}` in, `{"id":1,"ok":true,"result":...}` or
 * `{"id":1,"ok":false,"error":{"kind":...}}` out. Every op goes through the public surface of
 * `surrealdb`, as committed; nothing here speaks the wire protocol. An op with no 3.0 form
 * answers `Unsupported`, which the runner reports as a skip, so a run is a parity report.
 *
 * Each op is an Effect with an exact error. A call on a session takes the session's
 * requirements, and a call that needs a capability takes it from the layer that was built, so an
 * op that HTTP cannot do does not compile against the HTTP layer's context: the driver has to
 * answer `Unsupported` for it. A call in an interactive transaction is a function generic in its
 * `Queryable<R>`, sent into the body of `withTransaction`, where `R` is the body's own region:
 * the handle never leaves its body (decision 33).
 */

import {
    AccessName,
    AccessToken,
    type Capability,
    CborCodec,
    type Connection,
    type Credentials,
    Database,
    isHttpUrl,
    isWebSocketUrl,
    LiveQueryId,
    Namespace,
    type Queryable,
    type QueryChunk,
    type ServerFailure,
    type Session,
    type SqlExportOptions,
    Surreal,
    type SurrealError,
    type SurrealLayers,
    Table,
    type Tokens,
} from "@surrealdb/effect";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import sdk from "../../../sdk/package.json";
import { fromJson, type Json, toJson, type Unrepresentable } from "./json.ts";
import { committedLayers } from "./layers.ts";

// ---------------------------------------------------------------------------------------------
// The runner's contract, as `conformance/runner/protocol.ts` of `@surrealdb/protocol` has it.
// `unit/conformance/driver.test.ts` checks this list against that file.
// ---------------------------------------------------------------------------------------------

export const opNames = [
    "connect",
    "close",
    "version",
    "ping",
    "signin",
    "signup",
    "authenticate",
    "invalidate",
    "info",
    "use",
    "set",
    "unset",
    "query",
    "query_stream",
    "run",
    "live",
    "live_of",
    "live_id",
    "next_notification",
    "kill",
    "new_session",
    "fork_session",
    "list_sessions",
    "close_session",
    "begin",
    "commit",
    "cancel",
    "import",
    "export",
    "raw_rpc",
    "raw_http",
] as const;
export type OpName = (typeof opNames)[number];

export type Args = { readonly [name: string]: Json | undefined };

/** An error as the runner reads it. */
export interface ErrorInfo {
    readonly kind: string;
    readonly message?: string;
    readonly details?: Json;
    readonly code?: number;
    /** The statements of an import that failed, each as the runner reads an error. */
    readonly failures?: ReadonlyArray<Json>;
}

/** A failure of the driver itself, or an op with no 3.0 form. */
export class DriverFailure extends Data.TaggedError("DriverFailure")<{
    readonly info: ErrorInfo;
}> {}

const unsupported = (what: string) =>
    new DriverFailure({ info: { kind: "Unsupported", message: `surrealdb 3.0 has no ${what}` } });
const notFound = (what: string) => new DriverFailure({ info: { kind: "NotFound", message: what } });
const malformed = (what: string) =>
    new DriverFailure({ info: { kind: "Internal", message: `the runner sent ${what}` } });

// ---------------------------------------------------------------------------------------------
// Errors, as the runner names them
// ---------------------------------------------------------------------------------------------

/** The kind the server gives each of its ten errors. The table must name every tag. */
const serverKinds = {
    SurrealValidationError: "Validation",
    SurrealConfigurationError: "Configuration",
    SurrealThrownError: "Thrown",
    SurrealQueryError: "Query",
    SurrealSerializationError: "Serialization",
    SurrealNotAllowedError: "NotAllowed",
    SurrealNotFoundError: "NotFound",
    SurrealAlreadyExistsError: "AlreadyExists",
    SurrealServerConnectionError: "Connection",
    SurrealServerInternalError: "Internal",
} as const satisfies { readonly [Tag in ServerFailure["_tag"]]: string };

const isServerFailure = (error: { readonly _tag: string }): error is ServerFailure =>
    error._tag in serverKinds;

type Failure = SurrealError | DriverFailure | Unrepresentable;

/** The runner's form of an error. Details are written as typed JSON when they can be. */
const infoOf = (error: Failure): Effect.Effect<ErrorInfo> => {
    const withDetails = (info: ErrorInfo, details: unknown) =>
        details === undefined
            ? Effect.succeed(info)
            : Effect.match(toJson(details), {
                  onFailure: () => info,
                  onSuccess: (json): ErrorInfo => ({ ...info, details: json }),
              });
    if (error._tag === "DriverFailure") return Effect.succeed(error.info);
    if (error._tag === "Unrepresentable")
        return Effect.succeed({
            kind: "Unsupported",
            message: `typed JSON has no form for ${error.what}`,
        });
    if (error._tag === "SurrealUnsupportedFeatureError")
        return Effect.succeed({
            kind: "Unsupported",
            message: `${error.feature} on ${error.version}`,
        });
    // A call on a transaction that ended is refused by the client before it is sent, where the
    // server answers it with `Validation`: the request is invalid either way. The message says
    // which side refused. The client's other usage refusals have no server kind.
    if (error._tag === "SurrealUsageError" && error.reason === "transaction-ended")
        return Effect.succeed({
            kind: "Validation",
            message: "refused by the client before it was sent: transaction-ended",
        });
    if (error._tag === "SurrealAuthenticationError")
        return withDetails(
            { kind: "NotAllowed", message: error.message },
            error.details === undefined ? undefined : { kind: "Auth", details: error.details },
        );
    // An import that ran with statements that failed: each failure is the server's own error.
    if (error._tag === "SurrealImportError")
        return Effect.map(
            Effect.forEach(error.failures, infoOf),
            (failures): ErrorInfo => ({
                kind: "Query",
                message: `${error.failed} statements of the import failed`,
                failures: failures.map((failure): Json => ({ ...failure })),
            }),
        );
    // An endpoint beside the RPC answers with an HTTP status, not an error kind: the status says
    // what the server refused, and the driver names its kind, passing the server's text on.
    if (error._tag === "SurrealHttpError") {
        const kind =
            error.status === 400
                ? "Validation"
                : error.status === 401 || error.status === 403
                  ? "NotAllowed"
                  : error.status === 404
                    ? "NotFound"
                    : "Internal";
        return Effect.succeed({ kind, message: error.body, code: error.status });
    }
    if (isServerFailure(error))
        return withDetails(
            {
                kind:
                    error._tag === "SurrealServerInternalError"
                        ? error.kind
                        : serverKinds[error._tag],
                message: error.message,
                ...(error.code === 0 ? {} : { code: error.code }),
            },
            error.details,
        );
    return Effect.succeed({ kind: "Internal", message: error._tag });
};

// ---------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------

const textArg = (args: Args, name: string): Effect.Effect<string, DriverFailure> => {
    const value = args[name];
    return typeof value === "string"
        ? Effect.succeed(value)
        : Effect.fail(malformed(`no text for ${name}`));
};

const optionalText = (args: Args, name: string): string | undefined => {
    const value = args[name];
    return typeof value === "string" ? value : undefined;
};

type JsonObject = { readonly [key: string]: Json };
const isObject = (json: Json | undefined): json is JsonObject =>
    json !== null && json !== undefined && typeof json === "object" && !Array.isArray(json);

const bindingsOf = (args: Args): Effect.Effect<{ readonly [name: string]: unknown }, Failure> =>
    args.vars === undefined || args.vars === null
        ? Effect.succeed({})
        : Effect.flatMap(fromJson(args.vars), (vars) =>
              vars !== null && typeof vars === "object" && !Array.isArray(vars)
                  ? Effect.succeed(Object.fromEntries(Object.entries(vars)))
                  : Effect.fail(malformed("vars that are not an object")),
          );

/** The wire's sign-in keys (user, pass, ns, db, ac, record variables) as `Credentials`. */
const credentialsOf = (
    json: Json | undefined,
    signup: boolean,
): Effect.Effect<Credentials, Failure> => {
    if (!isObject(json)) return Effect.fail(malformed("credentials that are not an object"));
    const { ns, db, ac, ...rest } = json;
    const namespace = typeof ns === "string" ? Namespace(ns) : undefined;
    const database = typeof db === "string" ? Database(db) : undefined;
    if (!signup && typeof rest.user === "string" && typeof rest.pass === "string")
        return Effect.succeed({
            username: rest.user,
            password: Redacted.make(rest.pass),
            ...(namespace === undefined ? {} : { namespace }),
            ...(database === undefined ? {} : { database }),
        });
    if (typeof ac === "string" && namespace !== undefined && database !== undefined)
        return Effect.map(fromJson(rest), (variables) => ({
            access: AccessName(ac),
            namespace,
            database,
            variables:
                variables !== null && typeof variables === "object"
                    ? Object.fromEntries(Object.entries(variables))
                    : {},
        }));
    return Effect.fail(
        unsupported("sign-in with these credentials: a key, or record access without ns and db"),
    );
};

const tokensJson = (tokens: Tokens): Json => ({
    access: Redacted.value(tokens.access),
    ...(tokens.refresh === undefined ? {} : { refresh: Redacted.value(tokens.refresh) }),
});

// ---------------------------------------------------------------------------------------------
// The state of one scenario run
// ---------------------------------------------------------------------------------------------

/** What the WebSocket layer provides, and what the HTTP layer provides. */
type Connected =
    | {
          readonly transport: "ws";
          readonly scope: Scope.Closeable;
          readonly context: Context.Context<Surreal | Capability.All>;
      }
    | {
          readonly transport: "http";
          readonly scope: Scope.Closeable;
          readonly context: Context.Context<Surreal | Capability.Endpoints | Capability.Transfer>;
      };

/** A call that runs on a session or, sent into its body, in a transaction. */
type QueryOp = <R>(target: Queryable<R>) => Effect.Effect<Json, Failure, R>;

type Command =
    | {
          readonly _tag: "Run";
          readonly run: QueryOp;
          readonly reply: Deferred.Deferred<Json, Failure>;
      }
    | { readonly _tag: "Commit" }
    | { readonly _tag: "Cancel" };

/** The body of a transaction was told to cancel. Failing the body makes `withTransaction` cancel. */
class CancelRequested extends Data.TaggedError("CancelRequested") {}

/** A call run on the client's handle with the context its body had, after the body ended. */
type LateCall = (run: QueryOp) => Effect.Effect<Json, Failure>;

interface OpenTransaction {
    readonly session: string | undefined;
    readonly inbox: Queue.Queue<Command>;
    readonly done: Deferred.Deferred<Json, Failure>;
    /** The handle and the context of the body, captured when the body starts. */
    readonly late: Deferred.Deferred<LateCall>;
    /** Set once `commit` or `cancel` was sent; the transaction is kept, not forgotten. */
    ended: boolean;
}

interface Subscription {
    readonly session: string | undefined;
    readonly scope: Scope.Closeable;
    readonly id: Effect.Effect<LiveQueryId>;
    readonly events: Queue.Queue<LiveItem>;
}

/** What a subscription's queue holds: a notification, or the end of the query and why. */
type LiveItem =
    | { readonly _tag: "Event"; readonly json: Json }
    | { readonly _tag: "Ended"; readonly error: Failure };

/**
 * The item for the end of a live query's stream (N21). Only the client's word that the query
 * was killed is the runner's `KILLED`; a dropped connection, an overflow, a restart that failed or
 * any other ending is an error that names it, so the driver never answers for the server.
 */
export const endOf = (exit: Exit.Exit<void, SurrealError>): LiveItem => {
    if (Exit.isFailure(exit)) {
        const error = Exit.findErrorOption(exit);
        if (error._tag === "Some") {
            if (error.value._tag === "SurrealLiveClosedError" && error.value.reason === "killed")
                return { _tag: "Event", json: { action: "KILLED" } };
            const reason =
                error.value._tag === "SurrealLiveClosedError"
                    ? error.value.reason
                    : error.value._tag;
            return {
                _tag: "Ended",
                error: new DriverFailure({
                    info: { kind: "Internal", message: `the live query ended: ${reason}` },
                }),
            };
        }
    }
    return {
        _tag: "Ended",
        error: new DriverFailure({
            info: { kind: "Internal", message: "the live query ended without a reason" },
        }),
    };
};

interface OpenSession {
    readonly session: Session;
    readonly scope: Scope.Closeable;
}

interface DriverState {
    connected: Connected | undefined;
    readonly sessions: Map<string, OpenSession>;
    readonly transactions: Map<string, OpenTransaction>;
    readonly subscriptions: Map<string, Subscription>;
    handles: number;
}

const state: DriverState = {
    connected: undefined,
    sessions: new Map<string, OpenSession>(),
    transactions: new Map<string, OpenTransaction>(),
    subscriptions: new Map<string, Subscription>(),
    handles: 0,
};

const handle = (prefix: string): string => {
    state.handles += 1;
    return `${prefix}-${state.handles}`;
};

const connected: Effect.Effect<Connected, DriverFailure> = Effect.suspend(() =>
    state.connected === undefined
        ? Effect.fail(new DriverFailure({ info: { kind: "Internal", message: "not connected" } }))
        : Effect.succeed(state.connected),
);

const client: Effect.Effect<Connection, DriverFailure> = Effect.map(connected, (connection) =>
    Context.get(connection.context, Surreal),
);

/** The session an op names, or the connection's own. */
const sessionOf = (args: Args): Effect.Effect<Session, DriverFailure> => {
    const name = optionalText(args, "session");
    if (name === undefined) return client;
    const open = state.sessions.get(name);
    return open === undefined
        ? Effect.fail(notFound(`no session ${name}`))
        : Effect.succeed(open.session);
};

/** For an op that exists on a session only: a `txn` is refused, never ignored. */
const sessionOnly = (op: OpName, args: Args): Effect.Effect<Session, DriverFailure> =>
    args.txn === undefined || args.txn === null
        ? sessionOf(args)
        : Effect.fail(unsupported(`${op} in a transaction`));

/** Runs a call on the session the op names, or inside the transaction it names. */
const onTarget = (args: Args, run: QueryOp): Effect.Effect<Json, Failure> => {
    const txn = optionalText(args, "txn");
    if (txn === undefined) return Effect.flatMap(sessionOf(args), (session) => run(session));
    const open = state.transactions.get(txn);
    if (open === undefined || open.session !== optionalText(args, "session"))
        return Effect.fail(notFound(`no transaction ${txn} in that session`));
    // A call on a transaction that ended is run on the client's own handle, with the context its
    // body had, so the answer is the client's: it refuses the call with `transaction-ended`
    // before anything is sent (decision 33). The driver does not answer for it.
    if (open.ended) return Effect.flatMap(Deferred.await(open.late), (late) => late(run));
    const reply = Deferred.makeUnsafe<Json, Failure>();
    return Effect.andThen(
        Queue.offer(open.inbox, { _tag: "Run", run, reply }),
        Deferred.await(reply),
    );
};

/** The context of the WebSocket layer, for an op that needs a capability HTTP lacks. */
const capabilities = (what: string) =>
    Effect.flatMap(connected, (connection) =>
        connection.transport === "ws"
            ? Effect.succeed(connection)
            : Effect.fail(unsupported(`${what} over HTTP`)),
    );

const closeAll = Effect.suspend(() => {
    const open = state.connected;
    state.connected = undefined;
    state.sessions.clear();
    state.transactions.clear();
    state.subscriptions.clear();
    return open === undefined ? Effect.void : Scope.close(open.scope, Exit.void);
});

// ---------------------------------------------------------------------------------------------
// The ops
// ---------------------------------------------------------------------------------------------

/**
 * Typed JSON distinguishes 2f from 2. Preserve that distinction on both negotiated codecs
 * and when the runner pins plain `cbor`. `cbor.2` cannot be
 * insisted on: the client offers `cbor` beside it, and a server before 4.0 picks `cbor`, so the
 * driver answers `Unsupported` and the runner skips the scenario, as the protocol says.
 */
const transportOf = (
    args: Args,
): Effect.Effect<
    { readonly codecs: { readonly cbor: CborCodec; readonly cbor2?: CborCodec } },
    DriverFailure
> => {
    const cbor = new CborCodec({ preserveIntegralFloats: true });
    switch (args.format) {
        case undefined:
            return Effect.succeed({
                codecs: {
                    cbor,
                    cbor2: new CborCodec({ version: 2, preserveIntegralFloats: true }),
                },
            });
        case "cbor":
            return Effect.succeed({ codecs: { cbor } });
        case "cbor.2":
            return Effect.fail(unsupported("way to insist on cbor.2: it offers cbor beside it"));
    }
    return Effect.fail(malformed(`a format that is not one: ${JSON.stringify(args.format)}`));
};

const connectWith = (layers: SurrealLayers, args: Args): Effect.Effect<Json, Failure> =>
    Effect.gen(function* () {
        yield* closeAll;
        const url = yield* textArg(args, "url");
        const transport = yield* transportOf(args);
        const scope = yield* Scope.make();
        if (args.transport === "http") {
            if (!isHttpUrl(url))
                return yield* Effect.fail(malformed(`an HTTP address that is not one: ${url}`));
            const context = yield* Layer.buildWithScope(
                layers.layerHttp(url, { transport }),
                scope,
            );
            state.connected = { transport: "http", scope, context };
            return null;
        }
        if (!isWebSocketUrl(url))
            return yield* Effect.fail(malformed(`a WebSocket address that is not one: ${url}`));
        const context = yield* Layer.buildWithScope(
            layers.layerWebSocket(url, { transport }),
            scope,
        );
        state.connected = { transport: "ws", scope, context };
        return null;
    });

/**
 * A query's answer per statement, from `queryAnswers`: each statement's result, or the server's
 * failure for that statement, which does not fail the others.
 */
const perStatement =
    (sql: string, args: Args): QueryOp =>
    (target) =>
        Effect.flatMap(bindingsOf(args), (bindings) =>
            Effect.flatMap(target.queryAnswers(sql, { bindings }), (answers) =>
                Effect.forEach(
                    answers,
                    (answer): Effect.Effect<Json, Failure> =>
                        answer.ok
                            ? Effect.map(
                                  toJson(answer.value),
                                  (json): Json => ({
                                      ok: true,
                                      result: json,
                                  }),
                              )
                            : Effect.map(
                                  infoOf(answer.error),
                                  (info): Json => ({ ok: false, error: { ...info } }),
                              ),
                ),
            ),
        );

/**
 * The answer of a streamed query, statement by statement, as 2.2.2's driver gives it from the
 * frames: a statement's rows gathered until it finishes, its value when it was not streamed, or
 * its failure, which lets go of the rows it had sent.
 */
const streamedAnswers = (
    chunks: Iterable<QueryChunk>,
): Effect.Effect<ReadonlyArray<Json>, Failure> =>
    Effect.gen(function* () {
        const results: Array<Json> = [];
        const rows = new Map<number, Array<unknown>>();
        for (const chunk of chunks) {
            switch (chunk.kind) {
                case "rows":
                    rows.set(chunk.statement, [
                        ...(rows.get(chunk.statement) ?? []),
                        ...chunk.rows,
                    ]);
                    break;
                case "single":
                    results[chunk.statement] = { ok: true, result: yield* toJson(chunk.value) };
                    break;
                case "failed":
                    rows.delete(chunk.statement);
                    results[chunk.statement] = {
                        ok: false,
                        error: { ...(yield* infoOf(chunk.error)) },
                    };
                    break;
                case "finished":
                    if (results[chunk.statement] === undefined)
                        results[chunk.statement] = {
                            ok: true,
                            result: yield* toJson(rows.get(chunk.statement) ?? []),
                        };
                    break;
            }
        }
        return results;
    });

/** The flags `export` takes, each read by its name from the runner's options. */
const exportFlags = [
    "users",
    "accesses",
    "params",
    "functions",
    "analyzers",
    "apis",
    "buckets",
    "modules",
    "configs",
    "versions",
    "records",
    "sequences",
    "v3",
] as const;

const isRecord = (value: Json | undefined): value is { readonly [key: string]: Json } =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** The runner's options of an export, as `export` takes them: what is not one is left out. */
const exportOptionsOf = (args: Args): SqlExportOptions => {
    const given = args.options;
    if (!isRecord(given)) return {};
    const options: { -readonly [Flag in keyof SqlExportOptions]: SqlExportOptions[Flag] } = {};
    for (const flag of exportFlags) {
        const value = given[flag];
        if (typeof value === "boolean") options[flag] = value;
    }
    const tables = given.tables;
    if (typeof tables === "boolean") options.tables = tables;
    else if (Array.isArray(tables))
        options.tables = tables.filter((table): table is string => typeof table === "string");
    return options;
};

const ops: { readonly [Op in OpName]: (args: Args) => Effect.Effect<Json, Failure> } = {
    connect: (args) =>
        committedLayers === undefined
            ? Effect.fail(
                  unsupported(
                      "client layer yet: Surreal.layerWebSocket and Surreal.layerHttp are not built",
                  ),
              )
            : connectWith(committedLayers, args),
    close: () => Effect.as(closeAll, null),
    version: () => Effect.flatMap(client, (connection) => connection.version),
    ping: () => Effect.flatMap(client, (connection) => Effect.as(connection.health, null)),
    signin: (args) =>
        Effect.flatMap(sessionOnly("signin", args), (session) =>
            Effect.flatMap(credentialsOf(args.credentials, false), (credentials) =>
                Effect.map(session.signin(credentials), tokensJson),
            ),
        ),
    signup: (args) =>
        Effect.flatMap(sessionOnly("signup", args), (session) =>
            Effect.flatMap(credentialsOf(args.credentials, true), (credentials) =>
                Effect.map(session.signup(credentials), tokensJson),
            ),
        ),
    authenticate: (args) =>
        Effect.flatMap(
            sessionOnly("authenticate", args),
            (session): Effect.Effect<Json, Failure> => {
                // The runner gives back what `signin` answered: the tokens, or the access text.
                const token = args.token;
                const access =
                    typeof token === "string"
                        ? token
                        : typeof token === "object" &&
                            token !== null &&
                            "access" in token &&
                            typeof token.access === "string"
                          ? token.access
                          : undefined;
                return access === undefined
                    ? Effect.fail(malformed("a token that is neither text nor tokens"))
                    : Effect.as(session.authenticate(AccessToken(Redacted.make(access))), null);
            },
        ),
    invalidate: (args) =>
        Effect.flatMap(sessionOnly("invalidate", args), (session) =>
            Effect.as(session.invalidate, null),
        ),
    info: (args) =>
        Effect.flatMap(sessionOnly("info", args), (session) =>
            Effect.flatMap(session.auth(), toJson),
        ),
    use: (args) =>
        Effect.flatMap(sessionOnly("use", args), (session): Effect.Effect<Json, Failure> => {
            const namespace = optionalText(args, "namespace");
            const database = optionalText(args, "database");
            if (args.namespace === null || args.database === null)
                return Effect.fail(unsupported("way to clear the namespace or database"));
            // 3.0's `use` answers nothing: what it selected is what it was given.
            return Effect.as(
                session.use({
                    ...(namespace === undefined ? {} : { namespace: Namespace(namespace) }),
                    ...(database === undefined ? {} : { database: Database(database) }),
                }),
                { namespace: namespace ?? null, database: database ?? null },
            );
        }),
    set: (args) =>
        Effect.flatMap(sessionOnly("set", args), (session) =>
            Effect.flatMap(textArg(args, "name"), (name) =>
                Effect.flatMap(fromJson(args.value), (value) =>
                    Effect.as(session.set(name, value), null),
                ),
            ),
        ),
    unset: (args) =>
        Effect.flatMap(sessionOnly("unset", args), (session) =>
            Effect.flatMap(textArg(args, "name"), (name) => Effect.as(session.unset(name), null)),
        ),
    query: (args) =>
        Effect.flatMap(textArg(args, "sql"), (sql) => onTarget(args, perStatement(sql, args))),
    query_stream: (args) =>
        Effect.gen(function* () {
            if (args.txn !== undefined && args.txn !== null)
                return yield* Effect.fail(
                    unsupported("streamed query in a transaction from the driver"),
                );
            const connection = yield* capabilities("streamed query");
            const session = yield* sessionOf(args);
            const sql = yield* textArg(args, "sql");
            const bindings = yield* bindingsOf(args);
            // `queryStream` streams the chunks of every statement.
            const chunks = yield* Effect.provide(
                Stream.runCollect(session.queryStream(sql, { bindings })),
                connection.context,
            );
            return yield* streamedAnswers(chunks);
        }),
    run: (args) =>
        Effect.gen(function* () {
            const name = yield* textArg(args, "name");
            const session = yield* sessionOnly("run", args);
            const fnArgs = yield* fromJson(args.args ?? []);
            if (!Array.isArray(fnArgs))
                return yield* Effect.fail(malformed("run args must be an array"));
            if (args.version === undefined || args.version === null)
                return yield* Effect.flatMap(session.run(name, fnArgs), toJson);
            const functionVersion = yield* textArg(args, "version");
            return yield* Effect.flatMap(session.run(name, fnArgs, { functionVersion }), toJson);
        }),
    live: (args) =>
        Effect.gen(function* () {
            const table = yield* textArg(args, "table");
            const session = yield* sessionOnly("live", args);
            // A live query of diffs selects the JSON patches of each change.
            return yield* subscribe(args, (scope, context) =>
                Effect.provide(
                    args.diff === true
                        ? session.live(new Table(table), { select: "diff" })
                        : session.live(new Table(table)),
                    Context.add(context, Scope.Scope, scope),
                ),
            );
        }),
    live_of: (args) =>
        Effect.gen(function* () {
            const session = yield* sessionOnly("live_of", args);
            const id =
                isObject(args.id) && typeof args.id.$uuid === "string"
                    ? args.id.$uuid
                    : optionalText(args, "id");
            if (id === undefined)
                return yield* Effect.fail(malformed("a live query id that is not a uuid"));
            return yield* subscribe(args, (scope, context) =>
                Effect.provide(
                    session.liveOf(LiveQueryId(id)),
                    Context.add(context, Scope.Scope, scope),
                ),
            );
        }),
    live_id: (args) =>
        Effect.flatMap(subscriptionOf(args), (subscription) =>
            Effect.map(subscription.id, (id): Json => ({ $uuid: id })),
        ),
    next_notification: (args) =>
        Effect.flatMap(subscriptionOf(args), (subscription) =>
            Effect.flatMap(
                Effect.timeoutOrElse(Queue.take(subscription.events), {
                    duration: typeof args.timeout === "number" ? args.timeout : 5000,
                    orElse: () => Effect.succeed(undefined),
                }),
                (item): Effect.Effect<Json, Failure> =>
                    item === undefined
                        ? Effect.succeed(null)
                        : item._tag === "Event"
                          ? Effect.succeed(item.json)
                          : Effect.fail(item.error),
            ),
        ),
    kill: (args) =>
        Effect.flatMap(subscriptionOf(args), (subscription) => {
            if (subscription.session !== optionalText(args, "session"))
                return Effect.fail(
                    unsupported("kill from another session than the subscription's"),
                );
            // Leaving the live query's scope sends KILL.
            return Effect.as(Scope.close(subscription.scope, Exit.void), null);
        }),
    new_session: () =>
        Effect.gen(function* () {
            const connection = yield* capabilities("second session");
            const scope = yield* Scope.fork(connection.scope);
            const main = Context.get(connection.context, Surreal);
            const session = yield* Effect.provide(
                main.newSession(),
                Context.add(connection.context, Scope.Scope, scope),
            );
            const name = handle("session");
            state.sessions.set(name, { session, scope });
            return name;
        }),
    fork_session: (args) =>
        Effect.gen(function* () {
            const connection = yield* capabilities("second session");
            const source = yield* sessionOnly("fork_session", args);
            const scope = yield* Scope.fork(connection.scope);
            const session = yield* Effect.provide(
                source.fork,
                Context.add(connection.context, Scope.Scope, scope),
            );
            const name = handle("session");
            state.sessions.set(name, { session, scope });
            return name;
        }),
    list_sessions: () => Effect.fail(unsupported("list of the sessions on a connection")),
    close_session: (args) =>
        Effect.gen(function* () {
            const name = yield* textArg(args, "session");
            const open = state.sessions.get(name);
            if (open === undefined) return yield* Effect.fail(notFound(`no session ${name}`));
            state.sessions.delete(name);
            yield* Scope.close(open.scope, Exit.void);
            return null;
        }),
    begin: (args) =>
        Effect.gen(function* () {
            const connection = yield* capabilities("interactive transaction");
            const session = yield* sessionOnly("begin", args);
            const inbox = yield* Queue.unbounded<Command>();
            const done = Deferred.makeUnsafe<Json, Failure>();
            const began = Deferred.makeUnsafe<void>();
            const late = Deferred.makeUnsafe<LateCall>();
            const body = session.withTransaction((tx) =>
                Effect.andThen(Deferred.succeed(began, undefined), serve(tx, inbox, late)),
            );
            const outcome = Effect.matchEffect(Effect.provide(body, connection.context), {
                onSuccess: () => Deferred.succeed(done, null),
                onFailure: (error) =>
                    error._tag === "CancelRequested"
                        ? Deferred.succeed(done, null)
                        : Deferred.fail(done, error),
            });
            yield* Effect.forkIn(outcome, connection.scope);
            // The transaction exists once its body runs; a failure to begin ends `done` instead.
            yield* Effect.raceFirst(Deferred.await(began), Effect.asVoid(Deferred.await(done)));
            const name = handle("txn");
            state.transactions.set(name, {
                session: optionalText(args, "session"),
                inbox,
                done,
                late,
                ended: false,
            });
            return name;
        }),
    commit: (args) => endTransaction(args, { _tag: "Commit" }),
    cancel: (args) => endTransaction(args, { _tag: "Cancel" }),
    // The connection's own session imports and exports, as 2.2.2 does with its root session.
    import: (args) =>
        Effect.gen(function* () {
            const connection = yield* connected;
            const surql = yield* textArg(args, "surql");
            const db = Context.get(connection.context, Surreal);
            yield* Effect.provide(db.import(surql), connection.context);
            return null;
        }),
    export: (args) =>
        Effect.gen(function* () {
            const connection = yield* connected;
            const db = Context.get(connection.context, Surreal);
            return yield* Effect.provide(db.export(exportOptionsOf(args)), connection.context);
        }),
    raw_rpc: () =>
        Effect.fail(unsupported("raw RPC call: an SDK driver goes through the public surface")),
    raw_http: () =>
        Effect.fail(unsupported("raw HTTP request: an SDK driver goes through the public surface")),
};

/**
 * The body of a transaction: it keeps its handle and context for a call after the end, then runs
 * each call sent to it, until it is told to end.
 */
const serve = <R>(
    tx: Queryable<R>,
    inbox: Queue.Queue<Command>,
    late: Deferred.Deferred<LateCall>,
): Effect.Effect<void, CancelRequested, R> =>
    Effect.andThen(
        Effect.flatMap(Effect.context<R>(), (context) =>
            Deferred.succeed(late, (run) => Effect.provide(run(tx), context)),
        ),
        take(tx, inbox),
    );

const take = <R>(
    tx: Queryable<R>,
    inbox: Queue.Queue<Command>,
): Effect.Effect<void, CancelRequested, R> =>
    Effect.flatMap(Queue.take(inbox), (command): Effect.Effect<void, CancelRequested, R> => {
        switch (command._tag) {
            case "Run":
                return Effect.flatMap(Effect.exit(command.run(tx)), (exit) =>
                    Effect.andThen(Deferred.done(command.reply, exit), take(tx, inbox)),
                );
            case "Commit":
                return Effect.void;
            case "Cancel":
                return Effect.fail(new CancelRequested());
        }
    });

const endTransaction = (args: Args, command: Command): Effect.Effect<Json, Failure> =>
    Effect.gen(function* () {
        const name = yield* textArg(args, "txn");
        const open = state.transactions.get(name);
        if (open === undefined || open.session !== optionalText(args, "session") || open.ended)
            return yield* Effect.fail(notFound(`no transaction ${name} in that session`));
        open.ended = true;
        yield* Queue.offer(open.inbox, command);
        return yield* Deferred.await(open.done);
    });

const subscriptionOf = (args: Args): Effect.Effect<Subscription, DriverFailure> => {
    const name = optionalText(args, "subscription");
    const found = name === undefined ? undefined : state.subscriptions.get(name);
    return found === undefined
        ? Effect.fail(notFound("no such subscription"))
        : Effect.succeed(found);
};

/** Registers a live query in a scope of its own and pulls its events into a queue. */
const subscribe = (
    args: Args,
    register: (
        scope: Scope.Closeable,
        context: Context.Context<Surreal | Capability.All>,
    ) => Effect.Effect<
        {
            readonly id: { readonly current: Effect.Effect<LiveQueryId> };
            readonly events: Stream.Stream<
                { readonly action: string; readonly id?: unknown; readonly value?: unknown },
                SurrealError
            >;
        },
        SurrealError
    >,
): Effect.Effect<Json, Failure> =>
    Effect.gen(function* () {
        const connection = yield* capabilities("live query");
        const scope = yield* Scope.fork(connection.scope);
        const live = yield* register(scope, connection.context);
        const events = yield* Queue.unbounded<LiveItem>();
        const pump = Stream.runForEach(live.events, (event) =>
            Effect.flatMap(
                Effect.orElseSucceed(
                    Effect.flatMap(toJson(event.id), (record) =>
                        Effect.map(
                            toJson(event.value),
                            (result): Json => ({ action: event.action, record, result }),
                        ),
                    ),
                    (): Json => ({ action: event.action }),
                ),
                (json) => Queue.offer(events, { _tag: "Event", json }),
            ),
        );
        yield* Effect.forkIn(
            Effect.flatMap(Effect.exit(pump), (exit) => Queue.offer(events, endOf(exit))),
            scope,
        );
        const name = handle("live");
        state.subscriptions.set(name, {
            session: optionalText(args, "session"),
            scope,
            id: live.id.current,
            events,
        });
        return name;
    });

// ---------------------------------------------------------------------------------------------
// The line protocol
// ---------------------------------------------------------------------------------------------

const isOpName = (op: string): op is OpName => opNames.some((name) => name === op);

/**
 * The ops that answer `Unsupported` whatever they are given: 3.0 has no form for them. `hello`
 * names every other op (N21: `info` and `fork_session` work, and were left out).
 */
export const unsupportedOps: ReadonlyArray<OpName> = ["list_sessions", "raw_rpc", "raw_http"];

/** The ops that have a 3.0 form, for the runner's report. */
export const implemented: ReadonlyArray<OpName> = opNames.filter(
    (op) => !unsupportedOps.includes(op),
);

/** Answers one request of the runner. */
export const answer = (
    op: string,
    args: Args,
): Effect.Effect<
    { readonly ok: true; readonly result: Json } | { readonly ok: false; readonly error: ErrorInfo }
> => {
    if (op === "hello")
        return Effect.succeed({
            ok: true,
            result: { name: "surrealdb.js", version: sdk.version, ops: [...implemented] },
        });
    if (!isOpName(op)) return Effect.succeed({ ok: false, error: unsupported(`op ${op}`).info });
    return Effect.matchEffect(ops[op](args), {
        onFailure: (error) =>
            Effect.map(infoOf(error), (info) => ({ ok: false, error: info }) as const),
        onSuccess: (result) => Effect.succeed({ ok: true, result } as const),
    });
};

/** True for a value the runner can have written: typed JSON is plain JSON. */
const isJson = (value: unknown): value is Json => {
    if (
        value === null ||
        typeof value === "boolean" ||
        typeof value === "number" ||
        typeof value === "string"
    )
        return true;
    if (Array.isArray(value)) return value.every(isJson);
    if (typeof value === "object") return Object.values(value).every(isJson);
    return false;
};

/** Reads requests from standard input, one per line, and writes one answer for each. */
const serveLines = async (): Promise<void> => {
    const write = (line: unknown) => process.stdout.write(`${JSON.stringify(line)}\n`);
    // Standard output carries the protocol's lines alone: the client's log goes to standard error,
    // from every op and from every fiber an op starts.
    const toStderr = Logger.layer([Logger.withConsoleError(Logger.formatSimple)]);
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of Bun.stdin.stream()) {
        buffer += decoder.decode(chunk, { stream: true });
        for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (line === "") continue;
            const request: unknown = JSON.parse(line);
            if (!isJson(request) || !isObject(request) || typeof request.op !== "string") continue;
            const { id = null, op } = request;
            const args = isObject(request.args) ? request.args : {};
            const exit = await Effect.runPromiseExit(Effect.provide(answer(op, args), toStderr));
            write(
                Exit.isSuccess(exit)
                    ? { id, ...exit.value }
                    : { id, ok: false, error: { kind: "Internal", message: String(exit.cause) } },
            );
        }
    }
    await Effect.runPromise(Effect.provide(closeAll, toStderr));
};

if (import.meta.main) await serveLines();

/**
 * Type tests of the facade's surface (decision 14). Nothing here runs.
 *
 * - Coverage: every operation of the client's `Connection`, `Session` and `Queryable` has a method
 *   of the same name on the facade, and the facade has no other method but the ones listed here
 *   with their reason. An operation the client lane adds fails this file until the facade has it.
 * - Equality: for each form of each operation, the Promise's success and the failures its type
 *   names are exactly the core Effect's success and error union (decision 32).
 * - Parameters: the facade takes a value of each of the core's whole target and option types, with
 *   a decoder and without, where the core takes it. A target or an option the core's types gain
 *   fails this file until the facade has it.
 * - The capabilities of the layer decide what is callable (decision 30).
 */

import {
    AccessToken,
    Auth,
    type BatchOptions,
    type CallFailure,
    type Capability,
    type Connection,
    type ContentFields,
    type ContentOptions,
    type CreateTarget,
    type DateTime,
    type DeleteFields,
    type DeleteOptions,
    Duration,
    type HttpConfig,
    type InsertFields,
    type InsertOptions,
    isHttpUrl,
    isWebSocketUrl,
    type LiveFields,
    type LiveOfFields,
    type LiveOfOptions,
    type LiveOptions,
    LiveQueryId,
    Namespace,
    ok,
    type Queryable,
    type QueryFields,
    type QueryOptions,
    RecordId,
    type RecordIdRange,
    type RecordTarget,
    type RelateFields,
    type RelateOptions,
    type RowStreamFields,
    type RowStreamOptions,
    type SelectFields,
    type SelectOptions,
    type Session,
    type SessionOptions,
    type SqlOptions,
    type StartupFailure,
    type StringRecordId,
    Surreal,
    type SurrealDecodeError,
    type SurrealQueryError,
    type SurrealUsageError,
    statement,
    surql,
    Table,
    type TraceOptions,
    type TransactionOptions,
    type Transport,
    type UpdateFields,
    type UpdateOptions,
    type WebSocketConfig,
} from "@surrealdb/effect";
import { Effect, type Layer, Redacted, Schedule, Schema, type Stream, type Types } from "effect";
import {
    type AccessToken as FacadeAccessToken,
    type Tokens as FacadeTokens,
    type Transport as FacadeTransport,
    type Failures,
    type HttpConnectOptions,
    isSurrealError,
    type LiveSubscription,
    type MissingCapability,
    type PromiseQueryable,
    type PromiseSession,
    type PromiseSessionHandle,
    SurrealClient,
    type SurrealIterable,
    type SurrealPromise,
    type WebSocketConnectOptions,
} from "../../../../sdk/src/promise/index.ts";

type Assert<T extends true> = T;

/** The names of an object type's members that are written as strings. */
type Named<T> = Extract<keyof T, string>;

// ---------------------------------------------------------------------------------------------
// Coverage
// ---------------------------------------------------------------------------------------------

type Full = SurrealClient<Capability.All>;

/** What the facade adds to the client's operations, each with its reason. */
type Added =
    /** The connection's state is a value and a stream on the core; here a Promise and a loop. */
    | "statusChanges"
    /** The restores' reports are a value and a stream of the core's status view. */
    | "restored"
    | "restoredChanges"
    /** The last failure to connect is a value and a stream of the core's status view. */
    | "failure"
    | "failureChanges"
    /** The last failed renewal before expiry is a value and a stream of the core's status view. */
    | "renewal"
    | "renewalChanges"
    /** A session's tokens and selection are values and streams on the core (ruling 4). */
    | SessionAdded
    /** A client and a second session are closed by their owner; in the core, by their scope. */
    | "close";

/**
 * What the facade adds to a session's operations: the loops of its two watched values, and the
 * way a Promise program runs an Effect program on the session, with the client's services.
 */
type SessionAdded = "tokensChanges" | "usingChanges" | "runEffect";

export type Coverage = [
    Assert<Types.Equals<Exclude<Named<Connection>, Named<Full>>, never>>,
    Assert<Types.Equals<Exclude<Named<Full>, Named<Connection> | Added>, never>>,
    Assert<Types.Equals<Named<PromiseQueryable<Capability.All>>, Named<Queryable>>>,
    Assert<
        Types.Equals<Exclude<Named<PromiseSession<Capability.All>>, SessionAdded>, Named<Session>>
    >,
    Assert<
        Types.Equals<
            Exclude<Named<PromiseSessionHandle<Capability.All>>, Named<Session> | SessionAdded>,
            "close"
        >
    >,
];

// ---------------------------------------------------------------------------------------------
// Equality, form by form
// ---------------------------------------------------------------------------------------------

declare const db: Full;
declare const core: Connection;
declare const tx: PromiseQueryable<Capability.All>;

const person = new Table("person");
const one = new RecordId("person", 1);
const Person = Schema.Struct({ name: Schema.String });
const content = { name: "a" };

/** True when a Promise of the facade answers and fails exactly as the core's Effect does. */
type Same<P, F> = Types.Equals<[Awaited<P>, Failures<P>], [Effect.Success<F>, Effect.Error<F>]>;
/** The same for an iterable of the facade and the core's Stream. */
type SameStream<I, S> = Types.Equals<
    [I extends SurrealIterable<infer A, infer _E> ? A : never, Failures<I>],
    [Stream.Success<S>, Stream.Error<S>]
>;

const name = statement({
    text: "SELECT name FROM ONLY $id",
    bind: (id: RecordId) => ok({ id }),
    decode: (results) => ok(String(results[0])),
    classify: false,
});

/** A program the facade runs: on the client and on a session it answers and fails as it does. */
declare const program: Effect.Effect<number, SurrealUsageError | SurrealQueryError, Surreal>;
declare const handle: PromiseSessionHandle<Capability.All>;
const ranOnClient = db.runEffect(program);
const ranOnSession = handle.runEffect(program);

export type Equality = [
    Assert<Same<typeof ranOnClient, typeof program>>,
    Assert<Same<typeof ranOnSession, typeof program>>,
    Assert<Same<typeof selectDecoded, typeof coreSelectDecoded>>,
    Assert<Same<typeof selectPlain, typeof coreSelectPlain>>,
    Assert<Same<typeof createDecoded, typeof coreCreateDecoded>>,
    Assert<Same<typeof createContent, typeof coreCreateContent>>,
    Assert<Same<typeof createBare, typeof coreCreateBare>>,
    Assert<Same<typeof queryDecoded, typeof coreQueryDecoded>>,
    Assert<Same<typeof queryPlain, typeof coreQueryPlain>>,
    Assert<Same<typeof insertPlain, typeof coreInsertPlain>>,
    Assert<Same<typeof relatePlain, typeof coreRelatePlain>>,
    Assert<Same<typeof runDecoded, typeof coreRunDecoded>>,
    Assert<Same<typeof runPlain, typeof coreRunPlain>>,
    Assert<Same<typeof executed, typeof coreExecuted>>,
    // The facade gives its own tokens for the core's, with the core's failures.
    Assert<
        Types.Equals<
            [Awaited<typeof signedIn>, Failures<typeof signedIn>],
            [FacadeTokens, Effect.Error<ReturnType<Session["signin"]>>]
        >
    >,
    Assert<Same<typeof authenticated, ReturnType<Session["authenticate"]>>>,
    Assert<Same<typeof used, ReturnType<Session["use"]>>>,
    Assert<Same<typeof batch, ReturnType<Session["transaction"]>>>,
    Assert<Same<typeof version, Connection["version"]>>,
    Assert<Same<typeof health, Connection["health"]>>,
    Assert<Same<typeof invalidated, Session["invalidate"]>>,
    Assert<SameStream<typeof rowsDecoded, typeof coreRowsDecoded>>,
    Assert<SameStream<typeof rowsPlain, typeof coreRowsPlain>>,
    Assert<SameStream<typeof states, Connection["status"]["changes"]>>,
    // A restore's report is the core's, with the facade's tokens.
    Assert<
        Types.Equals<
            typeof reports,
            SurrealIterable<ReadonlyArray<FacadeTransport.Restored>, never>
        >
    >,
    Assert<
        Types.Equals<
            [Awaited<typeof report>, Failures<typeof report>],
            [ReadonlyArray<FacadeTransport.Restored>, never]
        >
    >,
    Assert<
        Types.Equals<
            Omit<FacadeTransport.Restored, "access" | "refresh">,
            Omit<
                Effect.Success<Connection["status"]["restored"]["current"]>[number],
                "access" | "refresh"
            >
        >
    >,
    Assert<Types.Equals<FacadeTransport.Restored["access"], FacadeAccessToken | undefined>>,
    Assert<
        Types.Equals<
            Awaited<typeof liveDecoded>,
            LiveSubscription<{ readonly name: string }, SurrealDecodeError>
        >
    >,
    Assert<Types.Equals<Failures<typeof liveDecoded>, CallFailure>>,
    Assert<Same<typeof txSelect, typeof coreSelectDecoded>>,
    Assert<Same<typeof gqlPlain, typeof coreGqlPlain>>,
    Assert<Same<typeof answers, typeof coreAnswers>>,
    Assert<Same<typeof traced, typeof coreTraced>>,
    Assert<SameStream<typeof chunks, typeof coreChunks>>,
    Assert<Same<typeof authDecoded, typeof coreAuthDecoded>>,
    Assert<Same<typeof authPlain, typeof coreAuthPlain>>,
    Assert<Same<typeof namespace, Session["namespace"]>>,
    Assert<Same<typeof database, Session["database"]>>,
    Assert<Same<typeof variables, Session["variables"]>>,
    Assert<
        Types.Equals<
            [Awaited<typeof accessToken>, Failures<typeof accessToken>],
            [FacadeAccessToken | undefined, Effect.Error<Session["accessToken"]>]
        >
    >,
    Assert<Same<typeof closed, Session["closed"]>>,
    Assert<Same<typeof reset, Session["reset"]>>,
    Assert<Same<typeof revoked, ReturnType<Session["revoke"]>>>,
    Assert<Same<typeof pgsql, ReturnType<Session["pgsql"]>>>,
    Assert<Same<typeof mysql, ReturnType<Session["mysql"]>>>,
    Assert<Same<typeof startup, Connection["startup"]>>,
    Assert<Types.Equals<Failures<typeof forked>, Effect.Error<Session["fork"]>>>,
    Assert<Types.Equals<Awaited<typeof forked>, PromiseSessionHandle<Capability.All>>>,
    Assert<Types.Equals<Full["id"], Session["id"]>>,
    Assert<Types.Equals<Full["supports"], Connection["supports"]>>,
    // A chunk is the transport's chunk, so a declaration can name it as either.
    Assert<
        SameStream<typeof chunks, Stream.Stream<Transport.StreamChunk, Failures<typeof chunks>>>
    >,
];

const selectDecoded = db.select(person, { decoder: Person, signal: AbortSignal.abort() });
const coreSelectDecoded = core.select(person, { decoder: Person });
const selectPlain = db.select(person);
const coreSelectPlain = core.select(person);
const createDecoded = db.create(person, { content, decoder: Person });
const coreCreateDecoded = core.create(person, { content, decoder: Person });
const createContent = db.create(person, { content, timeout: 10 });
const coreCreateContent = core.create(person, { content });
const createBare = db.create(person);
const coreCreateBare = core.create(person);
const queryDecoded = db.query("SELECT * FROM person", undefined, { decoder: Person });
const coreQueryDecoded = core.query("SELECT * FROM person", { decoder: Person });
const queryPlain = db.query(surql`SELECT * FROM ${person}`, {});
const coreQueryPlain = core.query(surql`SELECT * FROM ${person}`, { bindings: {} });
const insertPlain = db.insert(person, [content]);
const coreInsertPlain = core.insert(person, { content: [content] });
const relatePlain = db.relate(one, new Table("likes"), one, content);
const coreRelatePlain = core.relate(one, new Table("likes"), one, { content });
const runDecoded = db.run("fn::name", [], { decoder: Schema.String });
const coreRunDecoded = core.run("fn::name", [], { decoder: Schema.String });
const runPlain = db.run("fn::name");
const coreRunPlain = core.run("fn::name");
const executed = db.execute(name, [one]);
const coreExecuted = core.execute(name, one);
declare const credentials: Parameters<Session["signin"]>[0];
const signedIn = db.signin(credentials);
declare const token: Parameters<Session["authenticate"]>[0];
const authenticated = db.authenticate(token);
const used = db.use({});
const batch = db.transaction(["RETURN 1"]);
const version = db.version();
const health = db.health();
const invalidated = db.invalidate();
const rowsDecoded = db.queryRows("SELECT * FROM person", { decoder: Person });
const coreRowsDecoded = core.queryRows("SELECT * FROM person", { decoder: Person });
const rowsPlain = db.queryRows("SELECT * FROM person");
const coreRowsPlain = core.queryRows("SELECT * FROM person");
const states = db.statusChanges();
const reports = db.restoredChanges();
const report = db.restored();
const liveDecoded = db.live(person, { decoder: Person });
const txSelect = tx.select(person, { decoder: Person });

const gqlPlain = db.gql("MATCH (n) RETURN n");
const coreGqlPlain = core.gql("MATCH (n) RETURN n");
const answers = db.queryAnswers("RETURN 1; RETURN 2", { timeout: 10 });
const coreAnswers = core.queryAnswers("RETURN 1; RETURN 2");
const traced = db.queryTraced("SELECT * FROM person", { kinds: ["relations"] });
const coreTraced = core.queryTraced("SELECT * FROM person", { kinds: ["relations"] });
const chunks = db.queryStream("SELECT * FROM person; RETURN 1");
const coreChunks = core.queryStream("SELECT * FROM person; RETURN 1");
const authDecoded = db.auth({ decoder: Person });
const coreAuthDecoded = core.auth({ decoder: Person });
const authPlain = db.auth();
const coreAuthPlain = core.auth();
const namespace = db.namespace();
const database = db.database();
const variables = db.variables();
const accessToken = db.accessToken();
const closed = db.closed();
const reset = db.reset();
const revoked = db.revoke();
const pgsql = db.pgsql("SELECT 1", { rowMode: "array" });
const mysql = db.mysql("SELECT 1");
const startup = db.startup();
const forked = db.fork();

// ---------------------------------------------------------------------------------------------
// Parameters: every target and every option the core takes, the facade takes
// ---------------------------------------------------------------------------------------------

// A value of each of the core's whole target and option types. A variable, not a literal, so that
// it holds every field its type has: a form whose options lack one of them refuses it, because a
// form without a decoder refuses a key it does not name, and a field of another type does not fit.
// Each is first given to the core, so that each type is what the core's operation takes.
/** The core's targets, by the names the core exports them under. */
declare const recordTarget: RecordTarget;
declare const createTarget: CreateTarget;
declare const edge: Table | RecordId;
declare const selectOptions: SelectOptions;
declare const selectFields: SelectFields;
/** The member of a union of options that writes by `K`, or that writes by none of them. */
type Writes<O, K extends string> = Extract<O, { readonly [Key in K]: unknown }>;
type WritesNothing<O> = Exclude<
    O,
    Writes<O, "content"> | Writes<O, "merge"> | Writes<O, "replace"> | Writes<O, "patch">
>;
type ByWay<O> = readonly [
    WritesNothing<O>,
    Writes<O, "content">,
    Writes<O, "merge">,
    Writes<O, "replace">,
    Writes<O, "patch">,
];
declare const contentOptions: ByWay<ContentOptions>;
declare const contentFields: ByWay<ContentFields>;
declare const updateOptions: ByWay<UpdateOptions>;
declare const updateFields: ByWay<UpdateFields>;
declare const insertOptions: InsertOptions;
declare const insertFields: InsertFields;
declare const deleteOptions: DeleteOptions;
declare const deleteFields: DeleteFields;
declare const relateOptions: RelateOptions;
declare const relateFields: RelateFields;
declare const queryOptions: QueryOptions;
declare const queryFields: QueryFields;
declare const traceOptions: TraceOptions;
declare const rowOptions: RowStreamOptions;
declare const rowFields: RowStreamFields;
declare const liveOptions: LiveOptions;
declare const liveFields: LiveFields;
declare const liveOfOptions: LiveOfOptions;
declare const liveOfFields: LiveOfFields;
declare const batchOptions: BatchOptions;
declare const transactionOptions: TransactionOptions;
declare const sqlOptions: SqlOptions;
declare const sessionOptions: SessionOptions;
declare const webSocketConfig: WebSocketConfig;
declare const httpConfig: HttpConfig;
declare const live: Session;
const decoding = { decoder: Schema.Unknown } as const;

/** The core takes each of them: the types are the core's operations' own. */
export const coreTakes = [
    core.select(recordTarget, selectOptions),
    core.select(recordTarget, { ...selectFields, ...decoding }),
    core.create(createTarget, contentOptions[0]),
    core.create(createTarget, contentOptions[1]),
    core.create(createTarget, contentOptions[4]),
    core.create(createTarget, { ...contentFields[1], ...decoding }),
    core.create(createTarget, { ...contentFields[4], ...decoding }),
    core.upsert(recordTarget, updateOptions[0]),
    core.update(recordTarget, updateOptions[0]),
    core.upsert(recordTarget, updateOptions[1]),
    core.update(recordTarget, updateOptions[1]),
    core.upsert(recordTarget, updateOptions[2]),
    core.update(recordTarget, updateOptions[2]),
    core.upsert(recordTarget, updateOptions[3]),
    core.update(recordTarget, updateOptions[3]),
    core.upsert(recordTarget, updateOptions[4]),
    core.update(recordTarget, updateOptions[4]),
    core.update(recordTarget, { ...updateFields[1], ...decoding }),
    core.update(recordTarget, { ...updateFields[2], ...decoding }),
    core.update(recordTarget, { ...updateFields[3], ...decoding }),
    core.update(recordTarget, { ...updateFields[4], ...decoding }),
    core.insert(person, insertOptions),
    core.insert(person, { ...insertFields, ...decoding }),
    core.delete(recordTarget, deleteOptions),
    core.delete(recordTarget, { ...deleteFields, ...decoding }),
    core.relate(one, edge, one, relateOptions),
    core.relate(one, edge, one, { ...relateFields, ...decoding }),
    core.query("RETURN 1", queryOptions),
    core.query("RETURN 1", { ...queryFields, ...decoding }),
    core.gql("RETURN 1", queryOptions),
    core.queryAnswers("RETURN 1", queryOptions),
    core.queryTraced("RETURN 1", traceOptions),
    core.queryStream("RETURN 1", queryOptions),
    core.queryRows("RETURN 1", rowOptions),
    core.queryRows("RETURN 1", { ...rowFields, ...decoding }),
    live.live(recordTarget instanceof Table ? recordTarget : one, liveOptions),
    live.live(one, { ...liveFields, ...decoding }),
    live.liveOf(LiveQueryId("q"), liveOfOptions),
    live.liveOf(LiveQueryId("q"), { ...liveOfFields, ...decoding }),
    live.transaction(["RETURN 1"], batchOptions),
    live.withTransaction(() => Effect.void, transactionOptions),
    live.pgsql("SELECT 1", sqlOptions),
    live.mysql("SELECT 1", sqlOptions),
    core.newSession(sessionOptions),
    Surreal.layerWebSocket("wss://db.example.com", webSocketConfig),
    Surreal.layerHttp("https://db.example.com", httpConfig),
];

/** The facade takes each of them, with `signal` and `timeout` beside them. */
export const facadeTakes = [
    db.select(recordTarget, selectOptions),
    db.select(recordTarget, { ...selectFields, ...decoding, timeout: 10 }),
    db.create(createTarget, contentOptions[0]),
    db.create(createTarget, contentOptions[1]),
    db.create(createTarget, contentOptions[4]),
    db.create(createTarget, { ...contentFields[1], ...decoding, timeout: 10 }),
    db.create(createTarget, { ...contentFields[4], ...decoding, timeout: 10 }),
    db.upsert(recordTarget, updateOptions[0]),
    db.update(recordTarget, updateOptions[0]),
    db.upsert(recordTarget, updateOptions[1]),
    db.update(recordTarget, updateOptions[1]),
    db.upsert(recordTarget, updateOptions[2]),
    db.update(recordTarget, updateOptions[2]),
    db.upsert(recordTarget, updateOptions[3]),
    db.update(recordTarget, updateOptions[3]),
    db.upsert(recordTarget, updateOptions[4]),
    db.update(recordTarget, updateOptions[4]),
    db.update(recordTarget, { ...updateFields[1], ...decoding, timeout: 10 }),
    db.update(recordTarget, { ...updateFields[2], ...decoding, timeout: 10 }),
    db.update(recordTarget, { ...updateFields[3], ...decoding, timeout: 10 }),
    db.update(recordTarget, { ...updateFields[4], ...decoding, timeout: 10 }),
    // `insert`, `relate`, `query` and `gql` take their data before the options, as 2.2.2's did.
    db.insert(person, [], insertOptions),
    db.insert(person, [], { ...insertFields, ...decoding, timeout: 10 }),
    db.delete(recordTarget, deleteOptions),
    db.delete(recordTarget, { ...deleteFields, ...decoding, timeout: 10 }),
    db.relate(one, edge, one, undefined, relateOptions),
    db.relate(one, edge, one, undefined, { ...relateFields, ...decoding, timeout: 10 }),
    db.query("RETURN 1", undefined, queryOptions),
    db.query("RETURN 1", undefined, { ...queryFields, ...decoding, timeout: 10 }),
    db.gql("RETURN 1", undefined, queryOptions),
    db.queryAnswers("RETURN 1", queryOptions),
    db.queryTraced("RETURN 1", traceOptions),
    db.queryStream("RETURN 1", queryOptions),
    db.queryRows("RETURN 1", rowOptions),
    db.queryRows("RETURN 1", { ...rowFields, ...decoding, timeout: 10 }),
    db.live(recordTarget instanceof Table ? recordTarget : one, liveOptions),
    db.live(one, { ...liveFields, ...decoding, timeout: 10 }),
    db.liveOf(LiveQueryId("q"), liveOfOptions),
    db.liveOf(LiveQueryId("q"), { ...liveOfFields, ...decoding, timeout: 10 }),
    db.transaction(["RETURN 1"], batchOptions),
    db.withTransaction(async () => undefined, transactionOptions),
    db.pgsql("SELECT 1", sqlOptions),
    db.mysql("SELECT 1", sqlOptions),
    db.newSession(sessionOptions),
    tx.select(recordTarget, selectOptions),
    tx.update(recordTarget, updateOptions[2]),
];

/** Every key of every member of a union of options. */
type KeysOf<O> = O extends unknown ? keyof O : never;
/** The keys of the core's options that the facade's options lack. */
type Lacks<Core, Facade> = Exclude<KeysOf<Core>, KeysOf<NonNullable<Facade>>>;

/**
 * A form whose options are not generic takes a variable that has more than its type names, so the
 * values above do not hold it: its keys are compared here. A key the core's options gain fails
 * this until the facade's have it.
 */
export type Keys = [
    Assert<Types.Equals<Lacks<SessionOptions, Parameters<Full["newSession"]>[0]>, never>>,
    Assert<Types.Equals<Lacks<BatchOptions, Parameters<Full["transaction"]>[1]>, never>>,
    Assert<Types.Equals<Lacks<TransactionOptions, Parameters<Full["withTransaction"]>[1]>, never>>,
    Assert<Types.Equals<Lacks<SqlOptions, Parameters<Full["pgsql"]>[1]>, never>>,
    Assert<Types.Equals<Lacks<SqlOptions, Parameters<Full["mysql"]>[1]>, never>>,
    Assert<Types.Equals<Lacks<WebSocketConfig, WebSocketConnectOptions>, never>>,
    Assert<Types.Equals<Lacks<HttpConfig, HttpConnectOptions>, never>>,
    // The control: options that lack a key are found.
    Assert<Types.Equals<Lacks<SessionOptions, Omit<SessionOptions, "namespace">>, "namespace">>,
];

/** The URL forms of `connect` take the configuration of the core's layer of the same scheme. */
export const connectTakes = [
    SurrealClient.connect("wss://db.example.com", webSocketConfig),
    SurrealClient.connect("https://db.example.com", httpConfig),
];

export const kept = [db.liveOf(LiveQueryId("q"), { buffer: { capacity: 8, strategy: "sliding" } })];

// ---------------------------------------------------------------------------------------------
// The layer decides what is callable
// ---------------------------------------------------------------------------------------------

declare const webSocket: Layer.Layer<Surreal | Capability.All, StartupFailure>;
declare const http: Layer.Layer<
    Surreal | Capability.Endpoints | Capability.Transfer,
    StartupFailure
>;

/**
 * Exported, so that its type must be named in declarations: a client's type has the name the
 * entry exports, and `bun run qts:unbuilt` fails with TS2883 if it does not.
 */
export const connected = [SurrealClient.connect(webSocket), SurrealClient.connect(http)] as const;

export type Layers = [
    Assert<Types.Equals<Awaited<(typeof connected)[0]>, SurrealClient<Capability.All>>>,
    Assert<
        Types.Equals<
            Awaited<(typeof connected)[1]>,
            SurrealClient<Capability.Endpoints | Capability.Transfer>
        >
    >,
    Assert<Types.Equals<Failures<(typeof connected)[0]>, StartupFailure>>,
    Assert<Types.Equals<SurrealClient<never>["live"], MissingCapability<"live">>>,
    Assert<Types.Equals<SurrealClient<never>["queryRows"], MissingCapability<"streaming">>>,
    Assert<
        Types.Equals<SurrealClient<never>["withTransaction"], MissingCapability<"transactions">>
    >,
    Assert<Types.Equals<SurrealClient<never>["newSession"], MissingCapability<"sessions">>>,
    Assert<Types.Equals<SurrealClient<never>["fork"], MissingCapability<"sessions">>>,
    Assert<Types.Equals<SurrealClient<never>["queryStream"], MissingCapability<"streaming">>>,
];

/** The URL form gives the client of the layer the address names, and the same failures. */
export const byUrl = [
    SurrealClient.connect("ws://127.0.0.1:8000/rpc"),
    SurrealClient.connect("wss://db.example.com/rpc", {
        namespace: Namespace("app"),
        reconnect: Schedule.recurs(3),
        requestTimeout: "5 seconds",
        timeout: "10 seconds",
    }),
    SurrealClient.connect("http://127.0.0.1:8000/rpc"),
    SurrealClient.connect("https://db.example.com/rpc", {
        startup: "background",
        auth: async () => ({ username: "root", password: Redacted.make("root") }),
    }),
    SurrealClient.connect("ws://127.0.0.1:8000/rpc", {
        auth: Auth.token(AccessToken(Redacted.make("token"))),
    }),
] as const;

export type Urls = [
    Assert<Types.Equals<Awaited<(typeof byUrl)[0]>, SurrealClient<Capability.All>>>,
    Assert<Types.Equals<Awaited<(typeof byUrl)[1]>, SurrealClient<Capability.All>>>,
    Assert<
        Types.Equals<
            Awaited<(typeof byUrl)[2]>,
            SurrealClient<Capability.Endpoints | Capability.Transfer>
        >
    >,
    Assert<
        Types.Equals<
            Awaited<(typeof byUrl)[3]>,
            SurrealClient<Capability.Endpoints | Capability.Transfer>
        >
    >,
    Assert<Types.Equals<Failures<(typeof byUrl)[0]>, StartupFailure>>,
    Assert<Types.Equals<Failures<(typeof byUrl)[2]>, StartupFailure>>,
    // The URL form and the layer form give the same client.
    Assert<Types.Equals<(typeof byUrl)[0], (typeof connected)[0]>>,
    Assert<Types.Equals<(typeof byUrl)[2], (typeof connected)[1]>>,
];

/** An address that is not a literal is typed by the core's guards first. */
export const fromText = (address: string) =>
    isWebSocketUrl(address)
        ? SurrealClient.connect(address)
        : isHttpUrl(address)
          ? SurrealClient.connect(address)
          : undefined;

// ---------------------------------------------------------------------------------------------
// Handling a rejection
// ---------------------------------------------------------------------------------------------

/** Every tag a select can fail with is handled, and the compiler checks that none is left. */
export const handled = (error: Failures<typeof selectPlain>): string => {
    switch (error._tag) {
        case "SurrealConnectionUnavailableError":
        case "SurrealCallTerminatedError":
        case "SurrealTimeoutError":
        case "SurrealEncodeError":
        case "SurrealProtocolError":
        case "SurrealHttpError":
        case "SurrealUsageError":
            return "transport";
        case "SurrealValidationError":
        case "SurrealConfigurationError":
        case "SurrealThrownError":
        case "SurrealQueryError":
        case "SurrealSerializationError":
        case "SurrealNotAllowedError":
        case "SurrealNotFoundError":
        case "SurrealAlreadyExistsError":
        case "SurrealServerConnectionError":
        case "SurrealServerInternalError":
            return "server";
        default:
            return error satisfies never;
    }
};

export const caught = (thrown: unknown): string =>
    isSurrealError(thrown) ? thrown._tag : "not the client's";

export const disposable = async (): Promise<void> => {
    await using client = await SurrealClient.connect(webSocket);
    await using session = await client.newSession();
    const live = await session.live(person);
    for await (const event of live) {
        if (event.action === "GAP") continue;
        event.id satisfies RecordId;
    }
    const promise: SurrealPromise<string, CallFailure> = client.version();
    await promise;
    await Effect.runPromise(Effect.void);
};

// ---------------------------------------------------------------------------------------------
// The clauses of the record operations, as the core's (`typecheck/client/clauses.ts`)
// ---------------------------------------------------------------------------------------------

declare const knows: Table;
declare const when: DateTime;
declare const textId: StringRecordId;
declare const range: RecordIdRange;

/** What compiles on the core compiles here, with `signal` and `timeout` beside it. */
export const clauses = [
    db.select(person, {
        fields: ["name", "age"],
        where: surql`age > ${18}`,
        start: 10,
        limit: 5,
        fetch: ["friends"],
        version: when,
        serverTimeout: new Duration("5s"),
        timeout: 10,
    }),
    db.select(one, { value: "name", decoder: Schema.String }),
    db.select(person, { limit: 5, decoder: Schema.Array(Person), timeout: 10 }),
    db.select(textId),
    db.select(range, { fields: ["name"] }),
    db.create(textId),
    db.create(person, { content: { name: "Ada" }, output: "none" }),
    db.create(person, { content: { name: "Ada" }, decoder: Person, output: "after" }),
    db.create(person, { patch: [{ op: "add", path: "/name", value: "Ada" }] }),
    db.update(person, { merge: { age: 37 }, where: surql`name = ${"Ada"}`, output: "diff" }),
    db.update(one, { content: { name: "x" }, output: "after", signal: AbortSignal.abort() }),
    db.upsert(one, { merge: { name: "x" } }),
    db.upsert(one, { replace: { name: "Ada" }, decoder: Person }),
    db.update(one, { patch: [{ op: "remove", path: "/age" }] }),
    db.insert(person, [{}], { ignore: true, relation: false, output: "after" }),
    db.delete(one, { output: "before" }),
    db.delete(range, { output: "after", decoder: Schema.Array(Person) }),
    db.relate(one, knows, one, { since: 1952 }, { output: "none" }),
    db.relate(one, knows, one, { since: 1952 }, { output: "after", decoder: Person }),
    tx.select(person, { where: surql`age > ${18}`, decoder: Schema.Array(Person) }),
];

/**
 * Each form with a decoder, with every field of the core's options for it written out: a value of
 * an options type is not checked for keys a form lacks, a literal is.
 */
export const decodedClauses = [
    db.select(person, {
        fields: ["name"],
        where: surql`age > ${18}`,
        start: 1,
        limit: 1,
        fetch: ["friends"],
        version: when,
        serverTimeout: new Duration("5s"),
        decoder: Schema.Array(Person),
    }),
    db.create(person, {
        content: {},
        output: "after",
        serverTimeout: new Duration("5s"),
        version: when,
        decoder: Person,
    }),
    db.update(one, {
        merge: {},
        where: surql`age > ${18}`,
        output: "after",
        serverTimeout: new Duration("5s"),
        decoder: Person,
    }),
    db.insert(person, [{}], {
        relation: false,
        ignore: true,
        version: when,
        output: "after",
        serverTimeout: new Duration("5s"),
        decoder: Schema.Array(Person),
    }),
    db.delete(one, { output: "before", serverTimeout: new Duration("5s"), decoder: Person }),
    db.relate(
        one,
        knows,
        one,
        {},
        {
            output: "after",
            serverTimeout: new Duration("5s"),
            decoder: Person,
        },
    ),
    db.query("RETURN $a", { a: 1 }, { decoder: Schema.Array(Schema.Number) }),
    db.gql("MATCH (n) RETURN n", {}, { decoder: Schema.Unknown }),
    db.queryRows("SELECT * FROM person", { bindings: {}, bufferRows: 8, decoder: Person }),
    db.live(person, {
        select: "diff",
        where: surql`age > ${18}`,
        fetch: ["friends"],
        buffer: { capacity: 8, strategy: "sliding" },
        restart: true,
        decoder: Person,
    }),
    db.liveOf(LiveQueryId("q"), { buffer: { capacity: 8, strategy: "fail" }, decoder: Person }),
];

// @ts-expect-error a record is written one way: content and merge together are refused
export const twoWays = db.update(one, { content: { name: "Ada" }, merge: { age: 37 } });

// @ts-expect-error the same with a decoder: two ways of writing are refused
export const twoWaysDecoded = db.upsert(one, { replace: {}, patch: [], decoder: Person });

// @ts-expect-error a CREATE does not merge into a record: it writes content or a patch
export const createMerge = db.create(person, { merge: { age: 37 } });

// @ts-expect-error a condition is a BoundQuery: text would be written into the statement
export const textCondition = db.select(person, { where: "age > 18" });

// @ts-expect-error an output SurrealQL does not have is refused
export const badOutput = db.delete(one, { output: "everything" });

// @ts-expect-error a patch operation JSON Patch does not have is refused
export const badPatch = db.update(one, { patch: [{ op: "append", path: "/a", value: 1 }] });

// @ts-expect-error a server timeout is a Duration, not text written into the statement
export const textTimeout = db.select(person, { serverTimeout: "1s; REMOVE TABLE person" });

// @ts-expect-error UPDATE has no VERSION clause
export const updateVersion = db.update(one, { content: {}, version: when });

// @ts-expect-error RELATE has no UNIQUE clause (D38)
export const relateUnique = db.relate(one, knows, one, {}, { unique: true });

// @ts-expect-error a record passed as the options, not as their content, is refused
export const recordAsOptions = db.create(person, { name: "Ada" });

// @ts-expect-error DELETE has no VERSION clause
export const deleteVersion = db.delete(one, { version: when });

// @ts-expect-error `value` with `fields`: one selection or the other (N09)
export const fieldsWithValue = db.select(one, { fields: ["a"], value: "b" });
const bothSelections = { fields: ["a"], value: "b", decoder: Schema.String } as const;
// @ts-expect-error `value` with `fields`, with a decoder: one selection or the other
export const fieldsWithValueDecoded = db.select(one, bothSelections);

// @ts-expect-error a range is not one record: CREATE refuses it, as the core's does
export const createRange = db.create(range);

/** The WebSocket form of `connect` takes the WebSocket transport's options, as the core's layer. */
export const withTransport = SurrealClient.connect("wss://db.example.com", {
    transport: { heartbeat: { interval: 1000, timeout: 500 } },
    timeout: "10 seconds",
});

// @ts-expect-error the HTTP form takes no WebSocket transport options
export const httpHeartbeat = SurrealClient.connect("https://db.example.com", {
    transport: { heartbeat: { interval: 1000, timeout: 500 } },
});

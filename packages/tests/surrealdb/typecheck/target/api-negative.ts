/**
 * Mistakes that must not compile. Each `@ts-expect-error` fails the build if the line compiles.
 * Every rule in `v3/TYPES.md` that a type enforces has at least one case here.
 */

import {
    AccessName,
    AccessToken,
    Auth,
    type CallFailure,
    type Capability,
    type Connection,
    type ContentOptions,
    Database,
    err,
    Namespace,
    ok,
    type Queryable,
    type QueryOptions,
    RecordId,
    RefreshToken,
    type SessionId,
    Surreal,
    type SurrealConfig,
    type SurrealLiveClosedError,
    SurrealTimeoutError,
    SurrealTransactionOutcomeUnknownError,
    SurrealUnsupportedFeatureError,
    statement,
    Table,
    type TransactionHandle,
    type Transport,
} from "@surrealdb/effect";
import {
    Context,
    Data,
    Effect,
    Redacted,
    Schedule,
    Schema,
    Stream,
    SubscriptionRef,
    type Types,
} from "effect";

declare const db: Connection;
const id = new RecordId("person", "x");
const person = new Table("person");
const Person = Schema.Struct({ name: Schema.String });
const secret = Redacted.make("secret");

// ---- Every operation returns an Effect or a Stream (decision 9).

// @ts-expect-error an operation is not a thenable: it cannot be awaited
export const thenable: PromiseLike<unknown> = db.select(id);

declare const signal: AbortSignal;
// @ts-expect-error no operation takes an AbortSignal: interrupt the fiber instead
export const aborted = db.query("RETURN 1", { signal });

// ---- An undecoded answer is unknown, and a decoder is never dropped (decision 10).

export const undecodedIsUnknown = db.select(id).pipe(
    // @ts-expect-error without a decoder the answer is `unknown`
    Effect.map((row) => row.name),
);

// @ts-expect-error bindings go in the options object, where they cannot be read as options
export const looseBindings = db.query("RETURN $decoder", { decoder: "h264" });

const knows = new Table("knows");
// @ts-expect-error the content of an edge goes in the options, where options cannot be read as it
export const looseContent = db.relate(id, knows, id, { since: 1952 });

// @ts-expect-error the content of a record goes in the options, where options cannot be read as it
export const looseRecordContent = db.create(person, { name: "Ada" });

declare const ada: { readonly name: string; readonly age: number };
// @ts-expect-error nor can content held in a variable be passed where the options go
export const looseRecordVariable = db.update(person, ada);

// @ts-expect-error the 2.x shape, content then options, no longer exists: the decoder is in the options
export const contentThenDecoder = db.upsert(person, { name: "Ada" }, { decoder: Person });

// @ts-expect-error an insert has nothing to do without content
export const emptyInsert = db.insert(person);

const heldWithDecoder = { content: { name: "Ada" }, decoder: Person };
// @ts-expect-error a variable declared with the options of the form without a decoder holds none
export const typedContent: ContentOptions = heldWithDecoder;

const queryWithDecoder = { bindings: {}, decoder: Person };
// @ts-expect-error the same for every kind of options
export const typedQuery: QueryOptions = queryWithDecoder;

declare const anyRecord: Record<string, unknown>;
// @ts-expect-error an object that is not options is not taken for them: the plain form needs content
export const recordAsOptions = db.create(person, anyRecord);

// @ts-expect-error the same for the content of an edge
export const recordAsEdge = db.relate(id, knows, id, anyRecord);

// @ts-expect-error nor are the bindings themselves taken for the options of a query
export const bindingsAsOptions = db.query("SELECT * FROM person WHERE age > $min", anyRecord);

const hiddenDecoder: Record<string, unknown> = { content: { name: "Ada" }, decoder: Person };
// @ts-expect-error a decoder hidden in a record is not dropped: the record is not taken as options
export const hiddenInRecord = db.create(person, hiddenDecoder);

declare const contentAndMore: { readonly content: unknown; readonly [key: string]: unknown };
// @ts-expect-error a type with an index signature beside the content is refused as well
export const contentWithIndex = db.update(person, contentAndMore);

// @ts-expect-error nor is a record taken for the options of a live query
export const recordAsLiveOptions = db.live(person, anyRecord);

// @ts-expect-error an option a form does not have is refused beside one it has
export const extraOption = db.query("RETURN 1", { bindings: {}, signal });

declare const liveId: import("@surrealdb/effect").LiveQueryId;
// @ts-expect-error a query attached to by its id is never restarted
export const restartAttached = db.liveOf(liveId, {
    buffer: { capacity: 1, strategy: "fail" },
    restart: true,
});

// @ts-expect-error attaching to a query changes none of what it selects: liveOf takes no selection
export const selectAttached = db.liveOf(liveId, { select: "diff" });

declare const patterned: { readonly content: unknown } & {
    readonly [key: `dec${string}`]: unknown;
};
// @ts-expect-error a key pattern that could hide a decoder is refused
export const patternedOptions = db.create(person, patterned);

// The same, for every plain form: one real field beside one that is not.
// @ts-expect-error a misspelt option is refused beside a real one
export const misspeltRows = db.queryRows("SELECT 1", { bindings: {}, bufferRow: 1 });
// @ts-expect-error a misspelt decoder is refused, not sent as content
export const misspeltDecoder = db.create(person, { content: { name: "Ada" }, decodr: Person });
// @ts-expect-error a decoder under another case is refused
export const casedDecoder = db.update(person, { content: {}, Decoder: Person });
// @ts-expect-error a misspelt buffer is refused
export const misspeltBuffer = db.live(person, { restart: true, bufer: { capacity: 1 } });
// @ts-expect-error an option insert does not have is refused
export const insertExtra = db.insert(person, { content: [], onDuplicate: true });
// @ts-expect-error a field of the edge beside its content is refused
export const edgeExtra = db.relate(id, knows, id, { content: {}, since: 1952 });

declare const eitherOptions:
    | ContentOptions
    | { readonly content: unknown; readonly [key: string]: unknown };
// @ts-expect-error a union of options with one loose member is refused as a whole
export const looseUnion = db.create(person, eitherOptions);

// @ts-expect-error a key that belongs beside the buffer is refused inside it
export const restartInBuffer = db.live(person, {
    buffer: { capacity: 1, strategy: "fail", restart: true },
});

// @ts-expect-error an insert with empty options still has nothing to insert
export const emptyInsertOptions = db.insert(person, {});

// @ts-expect-error something that is not a decoder is not taken for one, or passed over
export const notADecoder = db.queryRows("SELECT * FROM person", { decoder: 1, bufferRows: 1 });

declare const encoderOnly: Schema.Encoder<string>;
// @ts-expect-error a schema that can only encode is not a decoder: its services are not known
export const encoder = db.select(id, { decoder: encoderOnly });

export const decodedCannotBeMisread = db.select(id, { decoder: Person }).pipe(
    // @ts-expect-error a decoded answer has the decoder's type and nothing more
    Effect.map((row) => row.age),
);

// ---- Errors are exact (decision 32).

export const impossibleTag = db.select(id).pipe(
    // @ts-expect-error a select cannot fail with a live-query error
    Effect.catchTag("SurrealLiveClosedError", () => Effect.void),
);

type VersionError = Effect.Error<typeof db.version>;
// @ts-expect-error the error union is exact: a tag cannot be added without changing this line
export const drift: Types.Equals<VersionError, CallFailure | SurrealLiveClosedError> = true;

export const liveHasNoFeatureError = db.live(person).pipe(
    // @ts-expect-error live queries depend on the transport, not the server's version
    Effect.catchTag("SurrealUnsupportedFeatureError", () => Effect.void),
);

export const signInHasNoResolverError = db.signin({ username: "root", password: secret }).pipe(
    // @ts-expect-error a sign-in is given its credentials: no provider runs, so none can fail
    Effect.catchTag("SurrealAuthResolverError", () => Effect.void),
);

export const undecodedEvents = Effect.gen(function* () {
    const changes = yield* db.live(person);
    return changes.events.pipe(
        // @ts-expect-error the events of a live query with no decoder cannot fail to decode
        Stream.catchTag("SurrealDecodeError", () => Stream.empty),
    );
});

export const notAVersionFeature = new SurrealUnsupportedFeatureError({
    // @ts-expect-error only a feature that depends on the server's version can be reported
    feature: "live",
    version: "3.0.0",
});

// ---- A conflict is repeated only for a unit the SDK made atomic (decision 37).

// @ts-expect-error a query may hold several statements that are not one transaction: no retry of conflicts
export const retriedQuery = db.query("UPDATE a SET n += 1", { retryConflicts: Schedule.recurs(3) });

declare const onTimeouts: Schedule.Schedule<unknown, SurrealTimeoutError<true>>;
// @ts-expect-error a conflict is all that is repeated: the schedule is given conflicts, not other failures
export const anyFailure = db.transaction(["RETURN 1"], { retryConflicts: onTimeouts });

// ---- An error cannot say something about delivery that did not happen (decisions 19 and 32).

const neverSent = new SurrealTimeoutError({ sent: false });

// @ts-expect-error a commit whose timeout was never sent has a known outcome: nothing happened
export const dishonest = new SurrealTransactionOutcomeUnknownError({ cause: neverSent });

type Timeout = Extract<CallFailure, { readonly _tag: "SurrealTimeoutError" }>;
export const narrowsBySent = (error: Timeout) =>
    error.sent
        ? new SurrealTransactionOutcomeUnknownError({ cause: error })
        : // @ts-expect-error after the check, this branch holds the timeout that was not sent
          new SurrealTransactionOutcomeUnknownError({ cause: error });

// ---- Identifiers do not mix (decision 29).

// @ts-expect-error a plain string is not a namespace
export const plainNamespace = db.use({ namespace: "app" });

// @ts-expect-error a database is not a namespace
export const swapped = db.use({ namespace: Database("main") });

export const swappedBack = Surreal.layerHttp("https://db.example.com", {
    // @ts-expect-error a namespace is not a database
    database: Namespace("app"),
});

// @ts-expect-error one brand is not made out of another
export const rebranded = Namespace(Database("main"));

declare const session: SessionId;
// @ts-expect-error nor out of a sealed id
export const unsealed = Namespace(session);

// @ts-expect-error a sealed id is not a plain string
export const plainSession: SessionId = "0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f70";

export const plainAccess = db.signin({
    // @ts-expect-error a plain string is not the name of an access method
    access: "account",
    namespace: Namespace("app"),
    database: Database("main"),
    variables: {},
});

export const accessAsNamespace = db.signin({
    access: AccessName("account"),
    // @ts-expect-error the name of an access method is not a namespace
    namespace: AccessName("account"),
    database: Database("main"),
    variables: {},
});

// @ts-expect-error a refresh token is not an access token
export const wrongToken = db.authenticate(RefreshToken(secret));

// @ts-expect-error a secret that is not marked as an access token cannot sign in
export const unmarkedToken = Auth.token(secret);

// @ts-expect-error an access token is built from a redacted value, never a plain string
export const exposedToken = AccessToken("token");

// @ts-expect-error a refresh token is built from a redacted value, never a plain string
export const exposedRefresh = RefreshToken("token");

// @ts-expect-error a refresh token is not made into an access token by wrapping it
export const laundered = AccessToken(RefreshToken(secret));

// @ts-expect-error a plain string is not the id of a live query
export const plainLiveId = db.liveOf("0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f70");

// ---- What the caller is shown, it cannot write.

// @ts-expect-error the connection's status can be read and watched, not set
export const forcedStatus = SubscriptionRef.set(db.status, "closed");

// @ts-expect-error what the last restores did can be read and watched, not set
export const forcedRestores = SubscriptionRef.set(db.status.restored, []);

// ---- A transport of the caller's own keeps the whole contract.

declare const copyless: Omit<Transport.TransportShape, "copy">;
// @ts-expect-error a transport implements `copy`: a session keeps its variables as it gives them
export const noCopy: Transport.TransportShape = copyless;

// @ts-expect-error a compensation gives the one call that undoes a late answer, not any value
export const badUndo: Transport.Call = { method: "query", compensate: () => ({ kill: true }) };

// ---- Each transport takes its own kind of address, and its own options (decision 34).

// @ts-expect-error a WebSocket layer does not take an HTTP address
export const httpToWebSocket = Surreal.layerWebSocket("https://db.example.com");

// @ts-expect-error an HTTP layer does not take a WebSocket address
export const webSocketToHttp = Surreal.layerHttp("wss://db.example.com/rpc");

declare const fromEnvironment: string;
// @ts-expect-error an address that is not a literal is narrowed first
export const unchecked = Surreal.layerWebSocket(fromEnvironment);

declare const schedule: NonNullable<SurrealConfig["reconnect"]>;
// @ts-expect-error HTTP has no connection to lose, so it takes no reconnect schedule
export const httpReconnect = Surreal.layerHttp("https://db.example.com", { reconnect: schedule });

// ---- What a transport cannot do is missing from its layer, so the program does not compile
// ---- (decision 30).

const overHttp = Surreal.layerHttp("https://db.example.com");
const watch = Effect.gen(function* () {
    const client = yield* Surreal;
    return yield* client.live(person);
}).pipe(Effect.scoped);
const transact = Effect.gen(function* () {
    const client = yield* Surreal;
    return yield* client.withTransaction((tx) => tx.select(id));
});
const second = Effect.gen(function* () {
    const client = yield* Surreal;
    return yield* client.newSession();
}).pipe(Effect.scoped);
const rows = Effect.gen(function* () {
    const client = yield* Surreal;
    return yield* Stream.runCollect(client.queryRows("SELECT * FROM person"));
});
type Runs = Effect.Effect<unknown, unknown>;

// @ts-expect-error HTTP cannot carry a live query
export const liveOverHttp: Runs = watch.pipe(Effect.provide(overHttp));

// @ts-expect-error HTTP cannot carry an interactive transaction
export const transactionOverHttp: Runs = transact.pipe(Effect.provide(overHttp));

// @ts-expect-error HTTP cannot carry a second session
export const sessionOverHttp: Runs = second.pipe(Effect.provide(overHttp));

// @ts-expect-error HTTP cannot stream rows
export const rowsOverHttp: Runs = rows.pipe(Effect.provide(overHttp));

// What an embedded engine's client provides: the transfer, and not the endpoints.
declare const engineContext: Context.Context<
    | Surreal
    | Capability.Live
    | Capability.Sessions
    | Capability.Transactions
    | Capability.Streaming
    | Capability.Transfer
>;
const exportModel = Effect.gen(function* () {
    const client = yield* Surreal;
    return yield* client.exportModel({ name: "m", version: "1" });
});
const exportText = Effect.gen(function* () {
    const client = yield* Surreal;
    return yield* client.export();
});
export const exportOnEngine: Runs = exportText.pipe(Effect.provide(engineContext));

// @ts-expect-error an embedded engine has no endpoints: a model export does not compile on it
export const modelOnEngine: Runs = exportModel.pipe(Effect.provide(engineContext));

// ---- A transaction's calls need their own transaction, and nothing that holds one leaves the
// ---- body (decision 33).

// @ts-expect-error the handle cannot be returned from its transaction
export const returned = db.withTransaction((tx) => Effect.succeed(tx));

// @ts-expect-error nor inside something else
export const wrapped = db.withTransaction((tx) => Effect.succeed({ tx }));

// @ts-expect-error a call that was not run cannot be returned either
export const unrun = db.withTransaction((tx) => Effect.succeed(tx.select(id)));

// @ts-expect-error nor a function that would make the call later
export const deferred = db.withTransaction((tx) => Effect.succeed(() => tx.select(id)));

// @ts-expect-error nor a stream of rows that was not run
export const unrunRows = db.withTransaction((tx) => Effect.succeed(tx.queryRows("SELECT 1")));

export const stashed = db.withTransaction((tx) => {
    // @ts-expect-error a handle is not a Queryable<unknown>, whose calls any service could run (a type of one's own with the same calls still is: examples.ts, structuralHandleLeaves)
    const wider: Queryable<unknown> = tx;
    return Effect.succeed(wider);
});

declare const escaped: TransactionHandle<"another transaction">;

// @ts-expect-error a call on a handle from elsewhere has nothing to run in
export const outside: Effect.Effect<unknown, CallFailure> = escaped.select(id);

const inAnother = db.withTransaction(() => escaped.select(id));
// @ts-expect-error and another transaction does not meet its need: the requirement stays
export const inAnotherRuns: Effect.Effect<unknown, unknown, Capability.Transactions> = inAnother;

// ---- A typed statement is run with its own arguments, and its declared errors stay (decision 11).

const personName = statement({
    text: "SELECT VALUE name FROM ONLY type::record('person', $id)",
    bind: (id: string) => ok({ id }),
    decode: ([name]) => (typeof name === "string" ? ok(name) : err({ _tag: "NotAName" as const })),
    classify: false,
});
const byInput = statement({
    text: "SELECT * FROM ONLY type::record('person', $id)",
    bind: (input: { readonly id: string }) => ok({ id: input.id }),
    decode: ([row]) => ok(row),
    classify: false,
});
class Denied extends Data.TaggedError("Denied")<{ readonly reason: string }> {}
class Locale extends Context.Service<Locale, { readonly language: string }>()("negative/Locale") {}
const guarded = statement({
    text: "SELECT VALUE name FROM ONLY $id",
    bind: (id: string) => ok({ id }),
    decode: ([name]) => Effect.map(Locale, () => String(name)),
    classify: (error) =>
        error._tag === "SurrealNotAllowedError" ? new Denied({ reason: error.message }) : error,
});

// @ts-expect-error a statement is run with the arguments its `bind` takes: one is missing
export const missingBinding = db.execute(personName);

// @ts-expect-error a binding of the wrong type does not compile
export const mistypedBinding = db.execute(personName, 9);

// @ts-expect-error an argument the statement does not take does not compile
export const extraBinding = db.execute(personName, "ada", "grace");

// @ts-expect-error a binding the statement requires cannot be left out of its input
export const missingField = db.execute(byInput, {});

// @ts-expect-error nor given with the wrong type
export const mistypedField = db.execute(byInput, { id: 9 });

// @ts-expect-error a declared error cannot be dropped at a boundary that does not allow it
export const unhandledDeclared: Effect.Effect<string, CallFailure, Locale> = db.execute(
    guarded,
    "ada",
);

// @ts-expect-error nor can the service a hook needs
export const unprovidedHook: Effect.Effect<string, CallFailure | Denied> = db.execute(
    guarded,
    "ada",
);

// @ts-expect-error the answer is what `decode` gives, not a type the caller chose
export const chosenAnswer: Effect.Effect<number, unknown, never> = db.execute(personName, "ada");

export const untaggedError = statement({
    text: "RETURN 1",
    bind: () => ok({}),
    // @ts-expect-error a hook's error is a tagged value, not free text
    decode: () => err("failed"),
    classify: false,
});

declare const unknownNeeds: Effect.Effect<string, Denied, unknown>;
export const unknownHook = statement({
    text: "RETURN 1",
    bind: () => ok({}),
    // @ts-expect-error a hook's services are known: `unknown` cannot reach the requirements
    decode: () => unknownNeeds,
    classify: false,
});

// @ts-expect-error a statement of another version of the protocol is not this one
export const otherVersion = db.execute({ ...personName, "~surrealdb/statement": 2 }, "ada");

type NegativePaths = { "/users": { get: [undefined, ReadonlyArray<string>] } };
// @ts-expect-error a path the API's definition does not name
export const unknownPath = db.api<NegativePaths>().get("/projects");
// @ts-expect-error without a decoder a custom API's body is `unknown`, not the definition's type
export const uncheckedBody: Effect.Effect<ReadonlyArray<string>, unknown> = db
    .api<NegativePaths>()
    .get("/users", { value: true });

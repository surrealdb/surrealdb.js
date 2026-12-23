/** Examples that must compile against `surrealdb` 3.0 unchanged. */

import {
    AccessToken,
    type ApiEndpointFailure,
    type ApiFailure,
    Auth,
    type CallFailure,
    type Capability,
    type Connection,
    Database,
    type Delivery,
    type delivery,
    deliveryOf,
    err,
    isTransactionConflict,
    isWebSocketUrl,
    type LiveQueryId,
    Namespace,
    ok,
    type Queryable,
    RecordId,
    type ServerFailure,
    type SessionFailure,
    type SignInFailure,
    type StartupFailure,
    Surreal,
    type SurrealConnectError,
    type SurrealDecodeError,
    type SurrealError,
    type SurrealHttpError,
    type SurrealLiveClosedError,
    type SurrealTimeoutError,
    type SurrealTransactionOutcomeUnknownError,
    type SurrealTransport,
    type SurrealUnsuccessfulApiError,
    type SurrealUnsupportedFeatureError,
    type SurrealUsageError,
    statement,
    surql,
    Table,
    type Tokens,
    type Transaction,
    type TransactionBody,
    type TransactionHandle,
    type Transport,
    WebSocketTransport,
} from "@surrealdb/effect";
import { WasmEngine } from "@surrealdb/wasm";
import {
    Config,
    Context,
    Data,
    type Duration,
    Effect,
    Layer,
    Redacted,
    Schedule,
    Schema,
    type Scope,
    type StandardSchema,
    Stream,
    type Types,
} from "effect";

const Person = Schema.Struct({ id: Schema.Unknown, name: Schema.String, age: Schema.Number });
const person = new Table("person");

// 1. Configuration: the client is a layer, and so is the transport. Names and tokens are branded,
//    so a database cannot be given where a namespace is meant.
const live = Layer.unwrap(
    Effect.gen(function* () {
        const token = yield* Config.Redacted("SURREAL_TOKEN");
        return Surreal.layerWebSocket("wss://db.example.com/rpc", {
            namespace: Namespace("app"),
            database: Database("main"),
            auth: Auth.token(AccessToken(token)),
            reconnect: Schedule.exponential("200 millis").pipe(Schedule.jittered),
            requestTimeout: "15 seconds",
        });
    }),
);

// 2. The same client over the embedded engine: a hermetic test, no network. `provideMerge` keeps
//    the engine's capabilities in the layer's output.
const test = Surreal.layer({ namespace: Namespace("t"), database: Database("t") }).pipe(
    Layer.provideMerge(WasmEngine.layerLocal({ storage: "memory" })),
);

// An embedded engine imports and exports through its own functions: `Capability.Transfer`.
export const engineTransfer = Effect.gen(function* () {
    const db = yield* Surreal;
    yield* db.import("OPTION IMPORT; CREATE person:one;");
    return yield* db.export({ records: true });
}).pipe(Effect.provide(test));

// 3. An address that is not a literal is narrowed before it reaches a transport.
const fromConfig = Layer.unwrap(
    Effect.gen(function* () {
        const url = yield* Config.String("SURREAL_URL");
        return isWebSocketUrl(url) ? Surreal.layerWebSocket(url) : Surreal.layerHttp("http://x");
    }),
);

// 4. Code that works on a session and inside a transaction alike takes a `Queryable<R>`.
const rename = <R>(db: Queryable<R>, name: string) =>
    db.query(surql`UPDATE person:grace SET name = ${name}`);

// 5. Operations.
const program = Effect.gen(function* () {
    const db = yield* Surreal;

    // A typed query: the decoder checks the answer, one entry per statement. Bindings and the
    // decoder travel in one options object, so a binding cannot be mistaken for an option.
    const [adults] = yield* db.query("SELECT * FROM person WHERE age > $min", {
        bindings: { min: 18 },
        decoder: Schema.Tuple([Schema.Array(Person)]),
    });
    const oldest = adults.reduce((most, row) => Math.max(most, row.age), 0);

    // The seam other libraries use: a BoundQuery. Undecoded, so `unknown`.
    const rows = yield* db.query(surql`SELECT name FROM person LIMIT ${10}`);

    // A read the caller is willing to send again: an ordinary retry.
    const ada = yield* db.select(new RecordId("person", "ada"), { decoder: Person }).pipe(
        Effect.retry({
            while: (error) => error._tag === "SurrealCallTerminatedError",
            times: 3,
        }),
    );

    // A call that never left is always safe to send again. `deliveryOf` says so for every error.
    const count = yield* db
        .run("count", [person])
        .pipe(Effect.retry({ while: (error) => deliveryOf(error) === "never-sent", times: 3 }));

    // An interactive transaction: commits on success, cancels on failure or interruption. The
    // handle's calls need this transaction, which only this body has, so neither the handle nor
    // a call on it can leave the body. `grace` is plain data and can.
    const created = yield* db.withTransaction(
        (tx) =>
            Effect.gen(function* () {
                const grace = yield* tx.create(person, {
                    content: { name: "Grace", age: 45 },
                    decoder: Person,
                });
                yield* tx.relate(
                    new RecordId("person", "ada"),
                    new Table("knows"),
                    new RecordId("person", "grace"),
                    { content: { since: 1952 } },
                );
                yield* rename(tx, "Grace Hopper");
                return grace;
            }),
        // A conflict is repeated only here, where the SDK made the unit atomic (decision 37).
        // The body runs again, so it does nothing outside the database.
        { retryConflicts: Schedule.recurs(5) },
    );

    // A live query: registered before the stream exists, killed when the scope closes.
    const changes = yield* db.live(person, {
        decoder: Person,
        buffer: { capacity: 256, strategy: "fail" },
    });
    // A live query of the fields, changes and links that matter, each value a binding.
    yield* db.live(person, {
        select: { fields: ["name", "age"] },
        where: surql`age > ${18}`,
        fetch: ["friends"],
    });
    yield* changes.events.pipe(
        Stream.runForEach((event) =>
            event.action === "GAP"
                ? Effect.log("refetch")
                : Effect.log(event.action, event.value.name),
        ),
        Effect.forkScoped,
    );

    // Rows as they arrive.
    const total = yield* db
        .queryRows("SELECT * FROM person", { decoder: Person, bufferRows: 1024 })
        .pipe(
            Stream.runFold(
                () => 0,
                (sum, row) => sum + row.age,
            ),
        );

    return { adults, oldest, rows, ada, count, created, total };
});

// A conflict can be told apart from other failures. It is not repeated by hand: a query of
// several statements may have applied the ones before it.
const reportConflict = (db: Connection) =>
    db
        .query("UPDATE counter SET n += 1")
        .pipe(
            Effect.catchIf(isTransactionConflict, (conflict) =>
                Effect.succeed(conflict.details.kind),
            ),
        );

// 6. A program that needs no capability runs over any transport, HTTP included.
const plain = Effect.gen(function* () {
    const db = yield* Surreal;
    return yield* db.transaction(["CREATE person:ada", "CREATE person:grace"]);
}).pipe(Effect.provide(Surreal.layerHttp("https://db.example.com")));

// 7. Errors are values, by tag. `sent` tells a timeout that never left from one that did.
const createOnce = (db: Connection, name: string) =>
    db.create(new RecordId("person", name), { content: { name, age: 0 }, decoder: Person }).pipe(
        Effect.catchTag("SurrealAlreadyExistsError", (error) =>
            Effect.succeed({ existing: error.message }),
        ),
        Effect.catchTag("SurrealTimeoutError", (error) =>
            error.sent ? Effect.fail(error) : Effect.succeed({ existing: "not sent" }),
        ),
    );

// 8. Any Standard Schema is a decoder. No Effect Schema is needed.
declare const personFromAnotherLibrary: StandardSchema.StandardSchemaV1<
    unknown,
    { readonly name: string }
>;
const named = (db: Connection) =>
    db
        .select(new RecordId("person", "ada"), { decoder: personFromAnotherLibrary })
        .pipe(Effect.map((row) => row.name));

// 9. Running it: the scope closes the socket, the reconnect fiber and every pending call. The
//    layer discharges the capabilities the program used.
const main = program.pipe(Effect.scoped, Effect.provide(live));
const testMain = program.pipe(Effect.scoped, Effect.provide(test));

// Type assertions: these lines stop compiling if the design's types drift. Each is an equality,
// so an error union or a requirement that gains or loses a member fails here.
declare const db: Connection;
declare const liveId: LiveQueryId;
const id = new RecordId("person", "ada");
const knows = new Table("knows");
const options = { decoder: Person, bufferRows: 16 };
const recordOptions = { content: { name: "Ada", age: 36 }, decoder: Person };
const calls = {
    query: db.query("RETURN 1"),
    queryBound: db.query("RETURN $n", { bindings: { n: 1 } }),
    queryDecoded: db.query("RETURN 1", { decoder: Schema.Tuple([Schema.Number]) }),
    queryRows: db.queryRows("SELECT * FROM person"),
    queryRowsDecoded: db.queryRows("SELECT * FROM person", { decoder: Person }),
    // An options object held in a variable still selects the form with the decoder.
    queryRowsFromVariable: db.queryRows("SELECT * FROM person", options),
    select: db.select(id),
    selectDecoded: db.select(id, { decoder: Person }),
    create: db.create(person, { content: {} }),
    createDecoded: db.create(person, { content: {}, decoder: Person }),
    // With no content, the decoder is still in the options and is still used.
    createDecodedOnly: db.create(person, { decoder: Person }),
    createEmpty: db.create(person),
    upsert: db.upsert(person, { content: {} }),
    upsertDecoded: db.upsert(person, { content: {}, decoder: Person }),
    update: db.update(person, { content: {} }),
    updateDecoded: db.update(person, { decoder: Person }),
    insert: db.insert(person, { content: [{}] }),
    insertDecoded: db.insert(person, { content: [{}], decoder: Person }),
    // Options held in a variable still select the form with the decoder, for every operation.
    createFromVariable: db.create(person, recordOptions),
    upsertFromVariable: db.upsert(person, recordOptions),
    updateFromVariable: db.update(person, recordOptions),
    insertFromVariable: db.insert(person, recordOptions),
    delete: db.delete(id),
    relate: db.relate(id, knows, id),
    relateDecoded: db.relate(id, knows, id, { content: {}, decoder: Person }),
    // With no content, the decoder is still the fourth argument and is still used.
    relateDecodedOnly: db.relate(id, knows, id, { decoder: Person }),
    run: db.run("fn::now"),
    runDecoded: db.run("fn::now", [], { decoder: Schema.String }),
    use: db.use({ namespace: Namespace("app") }),
    set: db.set("name", 1),
    unset: db.unset("name"),
    signin: db.signin({ username: "root", password: Redacted.make("root") }),
    signup: db.signup({ username: "root", password: Redacted.make("root") }),
    authenticate: db.authenticate(AccessToken(Redacted.make("token"))),
    invalidate: db.invalidate,
    transaction: db.transaction(["RETURN 1"]),
    withTransaction: db.withTransaction((tx) => tx.select(id)),
    transactionRows: db.withTransaction((tx) => Stream.runCollect(tx.queryRows("SELECT 1"))),
    live: db.live(person),
    liveDecoded: db.live(person, { decoder: Person }),
    liveOf: db.liveOf(liveId),
    liveOfDecoded: db.liveOf(liveId, { decoder: Person }),
    newSession: db.newSession(),
    version: db.version,
    health: db.health,
};
type Call = typeof calls;
type Events<T> = T extends Effect.Effect<infer Handle, infer _E, infer _R>
    ? Handle extends { readonly events: infer S }
        ? S
        : never
    : never;
type TransactionFailure =
    | CallFailure
    | SurrealTransactionOutcomeUnknownError
    | SurrealUnsupportedFeatureError;
type RowFailure = CallFailure | SurrealUnsupportedFeatureError;

const exactErrors: {
    readonly [Name in keyof Call]: Types.Equals<
        Call[Name] extends Stream.Stream<infer _A, infer E, infer _R>
            ? E
            : Effect.Error<Call[Name]>,
        {
            query: CallFailure;
            queryBound: CallFailure;
            queryDecoded: CallFailure | SurrealDecodeError;
            queryRows: RowFailure;
            queryRowsDecoded: RowFailure | SurrealDecodeError;
            queryRowsFromVariable: RowFailure | SurrealDecodeError;
            select: CallFailure;
            selectDecoded: CallFailure | SurrealDecodeError;
            create: CallFailure;
            createDecoded: CallFailure | SurrealDecodeError;
            createDecodedOnly: CallFailure | SurrealDecodeError;
            createEmpty: CallFailure;
            upsert: CallFailure;
            upsertDecoded: CallFailure | SurrealDecodeError;
            update: CallFailure;
            updateDecoded: CallFailure | SurrealDecodeError;
            insert: CallFailure;
            insertDecoded: CallFailure | SurrealDecodeError;
            createFromVariable: CallFailure | SurrealDecodeError;
            upsertFromVariable: CallFailure | SurrealDecodeError;
            updateFromVariable: CallFailure | SurrealDecodeError;
            insertFromVariable: CallFailure | SurrealDecodeError;
            delete: CallFailure;
            relate: CallFailure;
            relateDecoded: CallFailure | SurrealDecodeError;
            relateDecodedOnly: CallFailure | SurrealDecodeError;
            run: CallFailure;
            runDecoded: CallFailure | SurrealDecodeError;
            use: CallFailure;
            set: CallFailure;
            unset: CallFailure;
            signin: SignInFailure;
            signup: SignInFailure;
            authenticate: SignInFailure;
            invalidate: CallFailure;
            transaction: CallFailure;
            withTransaction: TransactionFailure;
            transactionRows: TransactionFailure;
            live: CallFailure;
            liveDecoded: CallFailure;
            liveOf: CallFailure;
            liveOfDecoded: CallFailure;
            newSession: SessionFailure;
            version: CallFailure;
            health: CallFailure;
        }[Name]
    >;
} = {
    query: true,
    queryBound: true,
    queryDecoded: true,
    queryRows: true,
    queryRowsDecoded: true,
    queryRowsFromVariable: true,
    select: true,
    selectDecoded: true,
    create: true,
    createDecoded: true,
    createDecodedOnly: true,
    createEmpty: true,
    upsert: true,
    upsertDecoded: true,
    update: true,
    updateDecoded: true,
    insert: true,
    insertDecoded: true,
    createFromVariable: true,
    upsertFromVariable: true,
    updateFromVariable: true,
    insertFromVariable: true,
    delete: true,
    relate: true,
    relateDecoded: true,
    relateDecodedOnly: true,
    run: true,
    runDecoded: true,
    use: true,
    set: true,
    unset: true,
    signin: true,
    signup: true,
    authenticate: true,
    invalidate: true,
    transaction: true,
    withTransaction: true,
    transactionRows: true,
    live: true,
    liveDecoded: true,
    liveOf: true,
    liveOfDecoded: true,
    newSession: true,
    version: true,
    health: true,
};

const exactNeeds: {
    readonly [Name in keyof Call]: Types.Equals<
        Call[Name] extends Stream.Stream<infer _A, infer _E, infer R>
            ? R
            : Effect.Services<Call[Name]>,
        {
            query: never;
            queryBound: never;
            queryDecoded: never;
            queryRows: Capability.Streaming;
            queryRowsDecoded: Capability.Streaming;
            queryRowsFromVariable: Capability.Streaming;
            select: never;
            selectDecoded: never;
            create: never;
            createDecoded: never;
            createDecodedOnly: never;
            createEmpty: never;
            upsert: never;
            upsertDecoded: never;
            update: never;
            updateDecoded: never;
            insert: never;
            insertDecoded: never;
            createFromVariable: never;
            upsertFromVariable: never;
            updateFromVariable: never;
            insertFromVariable: never;
            delete: never;
            relate: never;
            relateDecoded: never;
            relateDecodedOnly: never;
            run: never;
            runDecoded: never;
            use: never;
            set: never;
            unset: never;
            signin: never;
            signup: never;
            authenticate: never;
            invalidate: never;
            transaction: never;
            withTransaction: Capability.Transactions;
            transactionRows: Capability.Transactions | Capability.Streaming;
            live: Scope.Scope | Capability.Live;
            liveDecoded: Scope.Scope | Capability.Live;
            liveOf: Scope.Scope | Capability.Live;
            liveOfDecoded: Scope.Scope | Capability.Live;
            newSession: Scope.Scope | Capability.Sessions;
            version: never;
            health: never;
        }[Name]
    >;
} = {
    query: true,
    queryBound: true,
    queryDecoded: true,
    queryRows: true,
    queryRowsDecoded: true,
    queryRowsFromVariable: true,
    select: true,
    selectDecoded: true,
    create: true,
    createDecoded: true,
    createDecodedOnly: true,
    createEmpty: true,
    upsert: true,
    upsertDecoded: true,
    update: true,
    updateDecoded: true,
    insert: true,
    insertDecoded: true,
    createFromVariable: true,
    upsertFromVariable: true,
    updateFromVariable: true,
    insertFromVariable: true,
    delete: true,
    relate: true,
    relateDecoded: true,
    relateDecodedOnly: true,
    run: true,
    runDecoded: true,
    use: true,
    set: true,
    unset: true,
    signin: true,
    signup: true,
    authenticate: true,
    invalidate: true,
    transaction: true,
    withTransaction: true,
    transactionRows: true,
    live: true,
    liveDecoded: true,
    liveOf: true,
    liveOfDecoded: true,
    newSession: true,
    version: true,
    health: true,
};

const webSocket = Surreal.layerWebSocket("wss://db.example.com/rpc");
const http = Surreal.layerHttp("https://db.example.com");
const transport: Transport.WebSocketTransportLayer = WebSocketTransport.layer(
    "wss://db.example.com/rpc",
);
const engine: Transport.EngineTransportLayer = WasmEngine.layerLocal({ storage: "memory" });
const client = Surreal.layer();
type EngineCapabilities =
    | Capability.Live
    | Capability.Sessions
    | Capability.Transactions
    | Capability.Streaming
    | Capability.Transfer;

const exact: {
    // What the programs above need, and that a layer meets it.
    readonly programNeeds: Types.Equals<
        Effect.Services<typeof program>,
        Surreal | Capability.Transactions | Capability.Live | Capability.Streaming | Scope.Scope
    >;
    readonly mainNeeds: Types.Equals<Effect.Services<typeof main>, never>;
    readonly testNeeds: Types.Equals<Effect.Services<typeof testMain>, never>;
    readonly plainNeeds: Types.Equals<Effect.Services<typeof plain>, never>;
    // What a decoder gives back.
    readonly decodedAnswer: Types.Equals<
        Effect.Success<typeof calls.queryDecoded>,
        readonly [number]
    >;
    readonly undecodedAnswer: Types.Equals<
        Effect.Success<typeof calls.query>,
        ReadonlyArray<unknown>
    >;
    readonly decodedRow: Types.Equals<
        Stream.Success<typeof calls.queryRowsFromVariable>,
        { readonly name: string; readonly age: number; readonly id: unknown }
    >;
    readonly tokens: Types.Equals<Effect.Success<typeof calls.signin>, Tokens>;
    // What the events of a live query can fail with: a decode error only when there is a decoder.
    readonly liveEvents: Types.Equals<
        Stream.Error<Events<typeof calls.live>>,
        SurrealLiveClosedError
    >;
    readonly liveOfEvents: Types.Equals<
        Stream.Error<Events<typeof calls.liveOf>>,
        SurrealLiveClosedError
    >;
    readonly liveDecodedEvents: Types.Equals<
        Stream.Error<Events<typeof calls.liveDecoded>>,
        SurrealLiveClosedError | SurrealDecodeError
    >;
    readonly liveOfDecodedEvents: Types.Equals<
        Stream.Error<Events<typeof calls.liveOfDecoded>>,
        SurrealLiveClosedError | SurrealDecodeError
    >;
    readonly recordDecodedAnswer: Types.Equals<
        [
            Effect.Success<typeof calls.createDecodedOnly>,
            Effect.Success<typeof calls.updateDecoded>,
            Effect.Success<typeof calls.insertDecoded>,
        ],
        [typeof Person.Type, typeof Person.Type, typeof Person.Type]
    >;
    readonly relateDecodedAnswer: Types.Equals<
        Effect.Success<typeof calls.relateDecodedOnly>,
        { readonly name: string; readonly age: number; readonly id: unknown }
    >;
    // A handled error leaves the union, and a check of `sent` narrows a timeout.
    readonly created: Types.Equals<
        Effect.Error<ReturnType<typeof createOnce>>,
        | Exclude<
              CallFailure,
              { readonly _tag: "SurrealAlreadyExistsError" | "SurrealTimeoutError" }
          >
        | SurrealDecodeError
        | SurrealTimeoutError<true>
    >;
    // What each layer provides, fails with and needs.
    readonly webSocketLayer: Types.Equals<
        [
            Layer.Success<typeof webSocket>,
            Layer.Error<typeof webSocket>,
            Layer.Services<typeof webSocket>,
        ],
        [Surreal | Capability.All, StartupFailure, never]
    >;
    readonly httpLayer: Types.Equals<
        [Layer.Success<typeof http>, Layer.Error<typeof http>, Layer.Services<typeof http>],
        [Surreal | Capability.Endpoints | Capability.Transfer, StartupFailure, never]
    >;
    readonly transportLayer: Types.Equals<
        [
            Layer.Success<typeof transport>,
            Layer.Error<typeof transport>,
            Layer.Services<typeof transport>,
        ],
        [SurrealTransport | Capability.All, never, never]
    >;
    readonly engineLayer: Types.Equals<
        [Layer.Success<typeof engine>, Layer.Error<typeof engine>, Layer.Services<typeof engine>],
        [SurrealTransport | EngineCapabilities, SurrealConnectError, never]
    >;
    readonly clientLayer: Types.Equals<
        [Layer.Success<typeof client>, Layer.Error<typeof client>, Layer.Services<typeof client>],
        [Surreal, StartupFailure, SurrealTransport]
    >;
    readonly testLayer: Types.Equals<
        [Layer.Success<typeof test>, Layer.Error<typeof test>, Layer.Services<typeof test>],
        [
            Surreal | SurrealTransport | EngineCapabilities,
            StartupFailure | SurrealConnectError,
            never,
        ]
    >;
    // Every tag has a delivery.
    readonly everyTagHasADelivery: Types.Equals<keyof typeof delivery, SurrealError["_tag"]>;
    readonly delivery: Types.Equals<ReturnType<typeof deliveryOf>, Delivery>;
} = {
    programNeeds: true,
    mainNeeds: true,
    testNeeds: true,
    plainNeeds: true,
    decodedAnswer: true,
    undecodedAnswer: true,
    decodedRow: true,
    tokens: true,
    liveEvents: true,
    liveOfEvents: true,
    liveDecodedEvents: true,
    liveOfDecodedEvents: true,
    recordDecodedAnswer: true,
    relateDecodedAnswer: true,
    created: true,
    webSocketLayer: true,
    httpLayer: true,
    transportLayer: true,
    engineLayer: true,
    clientLayer: true,
    testLayer: true,
    everyTagHasADelivery: true,
    delivery: true,
};
export {
    createOnce,
    exact,
    exactErrors,
    exactNeeds,
    fromConfig,
    main,
    named,
    plain,
    reportConflict,
    testMain,
};

// 10. Where the transaction's type stops (decision 33, `v3/TYPES.md` technique 4).
//
// A service of the caller's own, even one keyed by the SDK's `Transaction` type, stays a
// requirement of `withTransaction`: only the body's own transaction is removed.
const Unrelated = Context.Service<Transaction<unknown>, { readonly n: number }>("unrelated");
const usesUnrelated = db.withTransaction(() =>
    Effect.gen(function* () {
        const unrelated = yield* Unrelated;
        return unrelated.n;
    }),
);
export const unrelatedServiceKept: Types.Equals<
    Effect.Services<typeof usesUnrelated>,
    Capability.Transactions | Transaction<unknown>
> = true;

// The same holds when the body also uses its handle, before the service or after it.
const handleThenUnrelated = db.withTransaction((tx) =>
    Effect.gen(function* () {
        yield* tx.select(id);
        return (yield* Unrelated).n;
    }),
);
const unrelatedThenHandle = db.withTransaction((tx) =>
    Effect.gen(function* () {
        const unrelated = yield* Unrelated;
        yield* tx.select(id);
        return unrelated.n;
    }),
);
export const unrelatedServiceKeptInEitherOrder: {
    readonly after: Types.Equals<
        Effect.Services<typeof handleThenUnrelated>,
        Capability.Transactions | Transaction<unknown>
    >;
    readonly before: Types.Equals<
        Effect.Services<typeof unrelatedThenHandle>,
        Capability.Transactions | Transaction<unknown>
    >;
} = { after: true, before: true };

// A function generic in the region can name it, and so can meet the requirement by hand. This
// compiles: the type proves only that a call is not run outside its body by accident. The handle
// is revoked when the transaction ends, and the call is checked when it runs.
const metByHand = <Region>(tx: TransactionHandle<Region>) =>
    tx
        .select(id)
        .pipe(
            Effect.provideService(Context.Service<Transaction<Region>, void>("by-hand"))(undefined),
        );
const escapedByHand = db.withTransaction((tx) => Effect.succeed(metByHand(tx)));
export const regionMetByHand: Types.Equals<
    Effect.Services<Effect.Success<typeof escapedByHand>>,
    never
> = true;

// A call that was not run, widened to need `unknown`, can leave the body: `Effect` is covariant
// in what it needs, so `Transaction<Region>` widens to `unknown`, and any service meets that. The
// handle itself cannot be widened so (`packages/tests/surrealdb/typecheck/target/api-negative.ts`, `stashed`). The same holds for a
// region read out of the type of `withTransaction` with `Parameters`, which any service may then
// name. In each case the type stops a call leaving by accident; the handle's revocation stands
// behind it when the call runs.
const widenedCall = db.withTransaction((tx) => {
    const call: Effect.Effect<unknown, CallFailure, unknown> = tx.select(id);
    return Effect.succeed(call);
});
export const widenedCallLeaves: Types.Equals<
    Effect.Services<Effect.Success<typeof widenedCall>>,
    unknown
> = true;

// A body declared apart from the call has the type `TransactionBody`, and needs only what the
// call does. One declared with an unbounded region of its own would need `Transaction<unknown>`,
// which nothing provides, so its program would not compile where it is run.
const readAda: TransactionBody<unknown, CallFailure, never> = (tx) => tx.select(id);
const declaredApart = db.withTransaction(readAda);
export const bodyDeclaredApart: Types.Equals<
    Effect.Services<typeof declaredApart>,
    Capability.Transactions
> = true;
const unbounded = db.withTransaction(<Rg>(tx: TransactionHandle<Rg>) => tx.select(id));
export const unboundedBodyNeedsMore: Types.Equals<
    Effect.Services<typeof unbounded>,
    Capability.Transactions | Transaction<unknown>
> = true;

// 11. The typed statement (decision 11). A producer with no Effect dependency returns plain
//     records; one that uses Effect returns effects. Both hand the SDK the same kind of value, and
//     `execute` gives exact channels at the call.
const personName = statement({
    text: "SELECT VALUE name FROM ONLY type::record('person', $id)",
    bind: (id: string) => ok({ id }),
    decode: ([name]) => (typeof name === "string" ? ok(name) : err({ _tag: "NotAName" as const })),
    classify: false,
});

class Locale extends Context.Service<Locale, { readonly language: string }>()("example/Locale") {}
class Denied extends Data.TaggedError("Denied")<{ readonly reason: string }> {}
class BadRow extends Data.TaggedError("BadRow")<{ readonly row: unknown }> {}

const greeting = statement({
    text: "SELECT VALUE name FROM ONLY type::record('person', $id)",
    bind: (input: { readonly id: string; readonly polite?: boolean }) => ok({ id: input.id }),
    decode: ([name]) =>
        Effect.gen(function* () {
            const locale = yield* Locale;
            if (typeof name !== "string") return yield* new BadRow({ row: name });
            return locale.language === "fr" ? `Bonjour ${name}` : `Hello ${name}`;
        }),
    // A server error the producer knows becomes its own; every other one is kept as it is.
    classify: (error: ServerFailure) =>
        error._tag === "SurrealNotAllowedError" ? new Denied({ reason: error.message }) : error,
});

const portable = db.execute(personName, "ada");
const withServices = db.execute(greeting, { id: "ada" });
const inTransaction = db.withTransaction((tx) => tx.execute(personName, "ada"));
// A boundary that handles the producer's errors, by tag, and provides its service.
const handled = withServices.pipe(
    Effect.catchTag("Denied", () => Effect.succeed("not allowed")),
    Effect.catchTag("BadRow", () => Effect.succeed("unreadable")),
    Effect.provideService(Locale)({ language: "en" }),
);

type NotServer = Exclude<CallFailure, ServerFailure>;
export const exactStatements: {
    readonly portableAnswer: Types.Equals<Effect.Success<typeof portable>, string>;
    readonly portableFails: Types.Equals<
        Effect.Error<typeof portable>,
        NotServer | { _tag: "NotAName" } | ServerFailure
    >;
    readonly portableNeeds: Types.Equals<Effect.Services<typeof portable>, never>;
    readonly withServicesAnswer: Types.Equals<Effect.Success<typeof withServices>, string>;
    readonly withServicesFails: Types.Equals<
        Effect.Error<typeof withServices>,
        | NotServer
        | BadRow
        | Denied
        | Exclude<ServerFailure, { readonly _tag: "SurrealNotAllowedError" }>
    >;
    readonly withServicesNeeds: Types.Equals<Effect.Services<typeof withServices>, Locale>;
    readonly inTransactionNeeds: Types.Equals<
        Effect.Services<typeof inTransaction>,
        Capability.Transactions
    >;
    readonly handledFails: Types.Equals<
        Effect.Error<typeof handled>,
        NotServer | Exclude<ServerFailure, { readonly _tag: "SurrealNotAllowedError" }>
    >;
    readonly handledNeeds: Types.Equals<Effect.Services<typeof handled>, never>;
} = {
    portableAnswer: true,
    portableFails: true,
    portableNeeds: true,
    withServicesAnswer: true,
    withServicesFails: true,
    withServicesNeeds: true,
    inTransactionNeeds: true,
    handledFails: true,
    handledNeeds: true,
};
export { greeting, personName };

// The handle can be widened to a type of the caller's own that has the calls it uses, because
// each call is covariant in what it needs. `Queryable<unknown>` is refused by name only
// (`packages/tests/surrealdb/typecheck/target/api-negative.ts`, `stashed`). The revocation stands behind this too.
interface Reader {
    readonly select: (what: Table | RecordId) => Effect.Effect<unknown, CallFailure, unknown>;
}
const structural = db.withTransaction((tx) => Effect.succeed<Reader>(tx));
export const structuralHandleLeaves: Types.Equals<Effect.Success<typeof structural>, Reader> = true;

// ---- The transport contract, as the author of a transport of their own writes against it.

// An HTTP failure carries the wait the server's `Retry-After` named, when it named one.
export const retryAfterOf = (failure: SurrealHttpError): Duration.Duration | undefined =>
    failure.retryAfter;

// A late answer is undone by one call made from it; a call can carry its own deadline too.
export const undoable: Transport.Call = {
    method: "query",
    params: ["LIVE SELECT * FROM person"],
    timeout: "5 seconds",
    compensate: (answer) =>
        Array.isArray(answer)
            ? { method: "query", params: ["KILL $id", { id: answer[0] }] }
            : undefined,
};

// A third-party transport implements `copy` and runs the check a call, a `begin` and a stream
// carry: each checked form can fail with the check's `SurrealUsageError`, and a plain one cannot.
declare const shape: Transport.TransportShape;
declare const begin: Transport.TransactionBegin;
declare const stream: Transport.StreamRequest;
declare const call: Transport.Call;
const recheck = (): SurrealUsageError | undefined => undefined;
export const contract: {
    readonly copy: Types.Equals<Transport.TransportShape["copy"], (value: unknown) => unknown>;
    readonly checkedRequest: Types.Equals<
        Effect.Error<ReturnType<typeof checkedRequest>>,
        Transport.RequestFailure | SurrealUsageError
    >;
    readonly checkedBegin: Types.Equals<
        Effect.Error<ReturnType<typeof checkedBegin>>,
        Transport.RequestFailure | SurrealUnsupportedFeatureError | SurrealUsageError
    >;
    readonly plainBegin: Types.Equals<
        Effect.Error<ReturnType<typeof plainBegin>>,
        Transport.RequestFailure | SurrealUnsupportedFeatureError
    >;
    readonly checkedStream: Types.Equals<
        Stream.Error<ReturnType<typeof checkedStream>>,
        Transport.RequestFailure | SurrealUnsupportedFeatureError | SurrealUsageError
    >;
    readonly plainStream: Types.Equals<
        Stream.Error<ReturnType<typeof plainStream>>,
        Transport.RequestFailure | SurrealUnsupportedFeatureError
    >;
} = {
    copy: true,
    checkedRequest: true,
    checkedBegin: true,
    plainBegin: true,
    checkedStream: true,
    plainStream: true,
};
function checkedRequest() {
    return shape.request({ ...call, recheck });
}
function checkedBegin() {
    return begin(undefined, { timeout: "1 second", recheck });
}
function plainBegin() {
    return begin(undefined, { timeout: "1 second" });
}
function checkedStream() {
    return stream({ ...call, recheck });
}
function plainStream() {
    return stream(call);
}

// The connection's status holds what the last restore of each session did.
export const lastRestores: Effect.Effect<ReadonlyArray<Transport.Restored>> =
    db.status.restored.current;

// A custom API endpoint, typed by its paths: the response is what the decoder gives, and with
// `value: true` the body alone. Through the `/api` endpoint it needs `Capability.Endpoints`.
type ExamplePaths = {
    "/users": { get: [undefined, ReadonlyArray<{ readonly name: string }>] };
};
const Users = Schema.Array(Schema.Struct({ name: Schema.String }));
export const listUsers: Effect.Effect<
    ReadonlyArray<{ readonly name: string }>,
    ApiFailure | SurrealDecodeError | SurrealUnsuccessfulApiError
> = db.api<ExamplePaths>().get("/users", { decoder: Users, value: true });
export const listUsersByEndpoint: Effect.Effect<
    ReadonlyArray<{ readonly name: string }>,
    ApiEndpointFailure | SurrealDecodeError | SurrealUnsuccessfulApiError,
    Capability.Endpoints
> = db.api<ExamplePaths>({ endpoint: true }).get("/users", { decoder: Users, value: true });

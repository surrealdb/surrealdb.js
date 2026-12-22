/**
 * The client's type surface, against the real declarations of `surrealdb` (decisions 9, 10,
 * 30, 32, 33 and 36). Nothing here runs.
 *
 * Every operation's error union and requirements are asserted with equality, so a tag or a
 * requirement added or removed fails here. The members of each part of the surface are those the
 * target named, written out at the end of this file.
 */

import {
    AccessToken,
    type CallFailure,
    type Capability,
    type ConfigLayerOptions,
    type Connection,
    type ConnectionConfig,
    type HttpConfig,
    type LiveHandle,
    type LiveQueryId,
    Namespace,
    type Queryable,
    type RecordId,
    type ServerFeature,
    type Session,
    type SessionFailure,
    type SignInFailure,
    type StartupFailure,
    type SurrealConfig,
    type SurrealDecodeError,
    type SurrealLayers,
    type SurrealTransactionOutcomeUnknownError,
    type SurrealUnsupportedFeatureError,
    type Table,
    type Transport,
} from "@surrealdb/effect";
import { type Effect, Redacted, Schema, type Scope, Stream, type Types } from "effect";

declare const db: Connection;
declare const liveId: LiveQueryId;
declare const id: RecordId;
declare const person: Table;
declare const knows: Table;
const Person = Schema.Struct({ id: Schema.Unknown, name: Schema.String, age: Schema.Number });
const options = { decoder: Person, bufferRows: 16 };
const recordOptions = { content: { name: "Ada", age: 36 }, decoder: Person };

const calls = {
    query: db.query("RETURN 1"),
    queryBound: db.query("RETURN $n", { bindings: { n: 1 } }),
    queryDecoded: db.query("RETURN 1", { decoder: Schema.Tuple([Schema.Number]) }),
    queryAnswers: db.queryAnswers("RETURN 1; THROW 'no'"),
    gqlAnswers: db.gqlAnswers("MATCH (p:person) RETURN p.name AS name"),
    queryStream: db.queryStream("SELECT * FROM person; SELECT * FROM knows"),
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
    startup: db.startup,
    queryTraced: db.queryTraced("SELECT ->knows->person FROM person", { kinds: ["relations"] }),
    auth: db.auth(),
    authDecoded: db.auth({ decoder: Person }),
    gql: db.gql("MATCH (p:person) RETURN p"),
    gqlDecoded: db.gql("MATCH (p:person) RETURN p", { decoder: Schema.Tuple([Schema.Unknown]) }),
    namespace: db.namespace,
    database: db.database,
    variables: db.variables,
    accessToken: db.accessToken,
    closed: db.closed,
    reset: db.reset,
    revoke: db.revoke(),
    pgsql: db.pgsql("SELECT 1"),
    mysql: db.mysql("SELECT 1", { atomic: true }),
    fork: db.fork,
};
type Call = typeof calls;

/** A chunk of a streamed query is the transport's chunk, so a declaration can name it as either. */
export const chunkIsTheTransports: Types.Equals<
    Stream.Success<Call["queryStream"]>,
    Transport.StreamChunk
> = true;
type TransactionFailure =
    | CallFailure
    | SurrealTransactionOutcomeUnknownError
    | SurrealUnsupportedFeatureError;
type RowFailure = CallFailure | SurrealUnsupportedFeatureError;

export const exactErrors: {
    readonly [Name in keyof Call]: Types.Equals<
        Call[Name] extends Stream.Stream<infer _A, infer E, infer _R>
            ? E
            : Effect.Error<Call[Name]>,
        {
            query: CallFailure;
            queryBound: CallFailure;
            queryDecoded: CallFailure | SurrealDecodeError;
            queryAnswers: CallFailure;
            gqlAnswers: CallFailure;
            queryStream: RowFailure;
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
            startup: StartupFailure;
            queryTraced: CallFailure | SurrealUnsupportedFeatureError;
            auth: CallFailure;
            authDecoded: CallFailure | SurrealDecodeError;
            gql: CallFailure;
            gqlDecoded: CallFailure | SurrealDecodeError;
            namespace: never;
            database: never;
            variables: never;
            accessToken: never;
            closed: never;
            reset: CallFailure;
            revoke: CallFailure | SurrealUnsupportedFeatureError;
            pgsql: CallFailure | SurrealUnsupportedFeatureError;
            mysql: CallFailure | SurrealUnsupportedFeatureError;
            fork: SessionFailure;
        }[Name]
    >;
} = {
    query: true,
    queryBound: true,
    queryDecoded: true,
    queryAnswers: true,
    gqlAnswers: true,
    queryStream: true,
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
    startup: true,
    queryTraced: true,
    auth: true,
    authDecoded: true,
    gql: true,
    gqlDecoded: true,
    namespace: true,
    database: true,
    variables: true,
    accessToken: true,
    closed: true,
    reset: true,
    revoke: true,
    pgsql: true,
    mysql: true,
    fork: true,
};

export const exactNeeds: {
    readonly [Name in keyof Call]: Types.Equals<
        Call[Name] extends Stream.Stream<infer _A, infer _E, infer R>
            ? R
            : Effect.Services<Call[Name]>,
        {
            query: never;
            queryBound: never;
            queryDecoded: never;
            queryAnswers: never;
            gqlAnswers: never;
            queryStream: Capability.Streaming;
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
            startup: never;
            queryTraced: never;
            auth: never;
            authDecoded: never;
            gql: never;
            gqlDecoded: never;
            namespace: never;
            database: never;
            variables: never;
            accessToken: never;
            closed: never;
            reset: never;
            revoke: never;
            pgsql: never;
            mysql: never;
            fork: Scope.Scope | Capability.Sessions;
        }[Name]
    >;
} = {
    query: true,
    queryBound: true,
    queryDecoded: true,
    queryAnswers: true,
    gqlAnswers: true,
    queryStream: true,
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
    startup: true,
    queryTraced: true,
    auth: true,
    authDecoded: true,
    gql: true,
    gqlDecoded: true,
    namespace: true,
    database: true,
    variables: true,
    accessToken: true,
    closed: true,
    reset: true,
    revoke: true,
    pgsql: true,
    mysql: true,
    fork: true,
};

// ---------------------------------------------------------------------------------------------
// The members of the target. Until the switch these were compared with `v3/target/surrealdb.ts`;
// that file is gone, and its member lists are written out here, so a member added or removed
// still fails. Each operation's tags and needs are asserted above, in `exactErrors` and
// `exactNeeds`.
// ---------------------------------------------------------------------------------------------

/** The named members of a type: a type-only symbol key of each side is its own. */
type Members<T> = Extract<keyof T, string>;

export const supportsIsAPredicate: Types.Equals<
    Connection["supports"],
    (feature: ServerFeature) => boolean
> = true;

export const sameAsTarget: {
    readonly connection: Types.Equals<
        Members<Connection>,
        | "accessToken"
        | "api"
        | "auth"
        | "authenticate"
        | "closed"
        | "create"
        | "database"
        | "delete"
        | "execute"
        | "export"
        | "exportModel"
        | "exportModelStream"
        | "exportStream"
        | "fork"
        | "gql"
        | "gqlAnswers"
        | "health"
        | "id"
        | "import"
        | "insert"
        | "invalidate"
        | "live"
        | "liveOf"
        | "mysql"
        | "namespace"
        | "newSession"
        | "pgsql"
        | "query"
        | "queryAnswers"
        | "queryRows"
        | "queryStatements"
        | "queryStream"
        | "queryTraced"
        | "refresh"
        | "relate"
        | "reset"
        | "revoke"
        | "run"
        | "select"
        | "set"
        | "signin"
        | "signup"
        | "startup"
        | "status"
        | "supports"
        | "tokens"
        | "transaction"
        | "unset"
        | "update"
        | "upsert"
        | "use"
        | "using"
        | "variables"
        | "version"
        | "withTransaction"
    >;
    readonly session: Types.Equals<
        Members<Session>,
        | "accessToken"
        | "api"
        | "auth"
        | "authenticate"
        | "closed"
        | "create"
        | "database"
        | "delete"
        | "execute"
        | "fork"
        | "gql"
        | "gqlAnswers"
        | "id"
        | "insert"
        | "invalidate"
        | "live"
        | "liveOf"
        | "mysql"
        | "namespace"
        | "pgsql"
        | "query"
        | "queryAnswers"
        | "queryRows"
        | "queryStatements"
        | "queryStream"
        | "queryTraced"
        | "refresh"
        | "relate"
        | "reset"
        | "revoke"
        | "run"
        | "select"
        | "set"
        | "signin"
        | "signup"
        | "tokens"
        | "transaction"
        | "unset"
        | "update"
        | "upsert"
        | "use"
        | "using"
        | "variables"
        | "withTransaction"
    >;
    readonly queryable: Types.Equals<
        Members<Queryable>,
        | "api"
        | "auth"
        | "create"
        | "delete"
        | "execute"
        | "gql"
        | "gqlAnswers"
        | "insert"
        | "query"
        | "queryAnswers"
        | "queryRows"
        | "queryStatements"
        | "queryStream"
        | "queryTraced"
        | "relate"
        | "run"
        | "select"
        | "update"
        | "upsert"
    >;
    readonly live: Types.Equals<Members<LiveHandle<unknown>>, "events" | "id">;
    readonly config: Types.Equals<
        Members<SurrealConfig>,
        | "auth"
        | "database"
        | "expiryMargin"
        | "invalidateOnExpiry"
        | "namespace"
        | "reconnect"
        | "requestTimeout"
        | "startup"
        | "variables"
    >;
    readonly httpConfig: Types.Equals<
        Members<HttpConfig>,
        | "auth"
        | "database"
        | "expiryMargin"
        | "invalidateOnExpiry"
        | "namespace"
        | "reconnect"
        | "requestTimeout"
        | "startup"
        | "transport"
        | "variables"
    >;
    readonly layers: Types.Equals<
        keyof SurrealLayers,
        "layer" | "layerWebSocket" | "layerHttp" | "layerConfig"
    >;
    readonly connectionConfig: Types.Equals<
        Members<ConnectionConfig>,
        "url" | "namespace" | "database" | "user"
    >;
    readonly configLayerOptions: Types.Equals<
        Members<ConfigLayerOptions>,
        | "expiryMargin"
        | "http"
        | "invalidateOnExpiry"
        | "requestTimeout"
        | "startup"
        | "variables"
        | "webSocket"
    >;
} = {
    connection: true,
    session: true,
    queryable: true,
    live: true,
    config: true,
    httpConfig: true,
    layers: true,
    connectionConfig: true,
    configLayerOptions: true,
};

/**
 * The `surrealdb` 3.0 entry: the Effect API of the core.
 *
 * This file imports each Effect module by its own path and never imports `effect/Schema` as a
 * value, so that loading the client does not load Effect's schema modules. The schema codecs are
 * in the `./schema` entry.
 */

// Every value, codec, utility and error of the values package, as 2.x re-exported them. Its
// classes are built into this entry, so a value made from a separate copy of the package is
// another class, which the wire check refuses.
export * from "@surrealdb/sqon";
export type {
    ApiAnswer,
    ApiBodyFields,
    ApiCallFields,
    ApiEndpointFailure,
    ApiEndpointOptions,
    ApiFailure,
    ApiInvokeFields,
    ApiMethod,
    ApiOptions,
    ApiRequest,
    ApiRequestDecoder,
    ApiResponse,
    DefaultPaths,
    PathDef,
    RequestBody,
    ResponseBody,
    SessionApi,
    SurrealApi,
    ValidPaths,
} from "./Api.ts";
export { type AwaitBeforeBinding, BoundQuery, surql, type TemplateValues } from "./BoundQuery.ts";
export * from "./Brand.ts";
export * as Capability from "./Capability.ts";
export type {
    AddPatch,
    AnyClauses,
    ChangePatch,
    ConditionClauses,
    CopyPatch,
    CreateClauses,
    CreateTarget,
    InsertClauses,
    MovePatch,
    Mutation,
    NoWriting,
    Output,
    Patch,
    RecordTarget,
    RemovePatch,
    ReplacePatch,
    SelectClauses,
    TestPatch,
    WriteClauses,
    Writing,
} from "./Clauses.ts";
export * from "./Expr.ts";
export * from "./errors.ts";
export type { DataStream, FetchOptions, Nullable, Version, VersionInfo } from "./Helpers.ts";
export { HttpQueryBudget } from "./HttpQueryBudget.ts";
// The reader of a server's error and the gates of the features that depend on the version, for
// a transport built outside the core, as the embedded engines are: one copy of each, so that an
// engine reads an error and gates a feature as the core's own transports do.
export { type ErrorSource, readServerError } from "./internal/server-error.ts";
export {
    isVersionSupported,
    MAXIMUM_VERSION,
    MINIMUM_VERSION,
    supports as versionSupports,
} from "./internal/version.ts";
export type {
    LiveAction,
    LiveEvent,
    LiveFieldNames,
    LiveFields,
    LiveHandle,
    LiveOperations,
    LiveOptions,
    LiveQueryFields,
    LiveResource,
    LiveSelection,
} from "./Live.ts";
export { LIVE_ACTIONS } from "./LiveActions.ts";
export { mergeBindings } from "./MergeBindings.ts";
export { d, type PrefixValue, r, s, u } from "./Prefixes.ts";
export type {
    Answer,
    AnyDecoder,
    Bindings,
    ContentFields,
    ContentOptions,
    Decoded,
    DecoderServices,
    DeleteFields,
    DeleteOptions,
    InsertFields,
    InsertOptions,
    NoIndexSignature,
    OnlyKeysOf,
    Queryable,
    QueryCall,
    QueryChunk,
    QueryFields,
    QueryOptions,
    QueryStats,
    RelateFields,
    RelateOptions,
    RowStreamFields,
    RowStreamOptions,
    RunFields,
    RunOptions,
    SelectFields,
    SelectOptions,
    StatementAnswer,
    StreamFields,
    StreamOptions,
    TracedAnswer,
    TraceFields,
    TraceOptions,
    UpdateFields,
    UpdateOptions,
    WithDecoder,
    WithoutDecoder,
} from "./Query.ts";
export type { QueryInput, QueryListRefusal } from "./QueryList.ts";
export { queryParams } from "./QueryParams.ts";
export type { RequestTimeoutLimit } from "./RequestTimeout.ts";
export {
    Auth,
    type BatchOptions,
    type BufferKeysOf,
    type Credentials,
    type LiveOfFields,
    type LiveOfOptions,
    type ProvidedAuth,
    type RefreshableTokens,
    type Session,
    type SessionOptions,
    type Tokens,
    type Using,
} from "./Session.ts";
export type {
    SqlBatchEntry,
    SqlColumn,
    SqlCommand,
    SqlDialect,
    SqlError,
    SqlOptions,
    SqlResult,
    SqlStatementErr,
    SqlStatementOk,
    SqlStatementResult,
    SqlStatements,
    SqlType,
} from "./Sql.ts";
export {
    type Classifier,
    type Err,
    type Execute,
    type ExecuteFailure,
    err,
    type FailureOf,
    type NeedsOf,
    type Ok,
    ok,
    type Reported,
    type Statement,
    statement,
    statementTarget,
    type Tagged,
    type ValueOf,
    type Work,
} from "./Statement.ts";
export type { QueryType, StatementResult } from "./StatementResult.ts";
export {
    type ConfigLayerFailure,
    type ConfigLayerOptions,
    type ConfigOf,
    type ConfigUser,
    type Connection,
    type ConnectionConfig,
    type HttpConfig,
    type HttpTransportOptions,
    type LayerConfig,
    type RenewalFailure,
    type StatusView,
    Surreal,
    type SurrealConfig,
    type SurrealLayers,
    type WebSocketConfig,
    type WebSocketTransportOptions,
} from "./Surreal.ts";
export * from "./Trace.ts";
export type {
    Batch,
    HandleOf,
    ReturnInBatch,
    SessionRoute,
    Transaction,
    TransactionBody,
    TransactionCalls,
    TransactionFailure,
    TransactionHandle,
    TransactionOptions,
    WithTransaction,
} from "./Transaction.ts";
export { inTransactionScope, isTransactionHandle } from "./Transaction.ts";
export type {
    ExportFailure,
    ExportOptions,
    ImportFailure,
    ImportInput,
    ImportOptions,
    MlExportOptions,
    ModelExportFailure,
    ModelExportOptions,
    SqlExportOptions,
    Transfer,
    TransferOptions,
} from "./Transfer.ts";
export { type HttpOptions, HttpTransport } from "./transport/Http.ts";
export type { ProgressCallback, TransferProgress } from "./transport/Transport.ts";
export * as Transport from "./transport/Transport.ts";
export {
    type ConnectionId,
    type ConnectionStatus,
    type Subscribable,
    SurrealTransport,
} from "./transport/Transport.ts";
export { type WebSocketOptions, WebSocketTransport } from "./transport/WebSocket.ts";
export * from "./Url.ts";

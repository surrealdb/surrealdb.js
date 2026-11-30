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
export { BoundQuery, surql } from "./BoundQuery.ts";
export * from "./Brand.ts";
export * as Capability from "./Capability.ts";
export type * from "./Clauses.ts";
export * from "./Expr.ts";
export * from "./errors.ts";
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
export type * from "./Live.ts";
export { LIVE_ACTIONS } from "./LiveActions.ts";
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
    QueryChunk,
    QueryFields,
    QueryOptions,
    RelateFields,
    RelateOptions,
    RowStreamFields,
    RowStreamOptions,
    SelectFields,
    SelectOptions,
    StatementAnswer,
    TracedAnswer,
    TraceFields,
    TraceOptions,
    UpdateFields,
    UpdateOptions,
    WithDecoder,
    WithoutDecoder,
} from "./Query.ts";
export {
    Auth,
    type BatchOptions,
    type BufferKeysOf,
    type Credentials,
    type LiveOfFields,
    type LiveOfOptions,
    type Session,
    type SessionOptions,
    type Tokens,
} from "./Session.ts";
export type * from "./Sql.ts";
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
    type Tagged,
    type ValueOf,
    type Work,
} from "./Statement.ts";
export {
    type Connection,
    type HttpConfig,
    type HttpTransportOptions,
    type LayerConfig,
    type StatusView,
    Surreal,
    type SurrealConfig,
    type SurrealLayers,
    type WebSocketConfig,
    type WebSocketTransportOptions,
} from "./Surreal.ts";
export * from "./Trace.ts";
export type * from "./Transaction.ts";
export { type HttpOptions, HttpTransport } from "./transport/Http.ts";
export * as Transport from "./transport/Transport.ts";
export {
    type ConnectionId,
    type ConnectionStatus,
    type Subscribable,
    SurrealTransport,
} from "./transport/Transport.ts";
export { type WebSocketOptions, WebSocketTransport } from "./transport/WebSocket.ts";
export * from "./Url.ts";

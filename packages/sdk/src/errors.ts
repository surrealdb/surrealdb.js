import { Duration, type SqonError } from "@surrealdb/sqon";
import type { Feature } from "./internal/feature";
import type { ApiResponse } from "./query/api";
import type { Session, StandardSchemaV1 } from "./types";
import { hasSymbol, markSymbol, SERVER_ERROR_SYMBOL, SURREAL_ERROR_SYMBOL } from "./utils/symbols";

/**
 * The base error class for all SurrealDB SDK errors.
 */
export class SurrealError extends Error {
    constructor(message?: string, options?: ErrorOptions) {
        super(message, options);
        markSymbol(this, SURREAL_ERROR_SYMBOL);
    }
}

/**
 * Whether a value is an error thrown by this SDK.
 *
 * Unlike `instanceof SurrealError`, this holds across copies of the SDK, as when an application
 * and a library it depends on each install their own. Tell the kinds apart by `name`, which every
 * error class sets.
 *
 * @param value The value to check
 */
export function isSurrealError(value: unknown): value is SurrealError {
    return hasSymbol(value, SURREAL_ERROR_SYMBOL);
}

/**
 * Whether a value is an error the server reported: a `ServerError` or one of its subclasses.
 *
 * Unlike `instanceof ServerError`, this holds across copies of the SDK. Tell the kinds apart by
 * `kind`, and read `details` for what the server said about it.
 *
 * @param value The value to check
 */
export function isServerError(value: unknown): value is ServerError {
    return hasSymbol(value, SERVER_ERROR_SYMBOL);
}

/**
 * Thrown when a SQON value or codec operation fails within the SDK.
 */
export class SurrealSqonError extends SurrealError {
    override name = "SurrealSqonError";

    readonly inner: SqonError;

    constructor(inner: SqonError) {
        super(inner.message, { cause: inner });
        this.inner = inner;
    }
}

/**
 * Thrown when a call has been terminated because the connection was closed
 */
export class CallTerminatedError extends SurrealError {
    override name = "CallTerminatedError";
    override message = "The call has been terminated because the connection was closed";

    /**
     * Whether the request had been written to the connection before it closed.
     *
     * `true` means the server may have received it, and a write may have been applied, so it is
     * not safe to repeat without first reading back what happened. `false` means it never left
     * the client, and repeating it is safe. `undefined` when the engine cannot tell.
     */
    readonly sent: boolean | undefined;

    constructor(options?: { sent?: boolean }) {
        super();
        this.sent = options?.sent;
    }
}

/**
 * Thrown when reconnect attempts have been exhausted
 */
export class ReconnectExhaustionError extends SurrealError {
    override name = "ReconnectExhaustionError";
    override message = "The reconnect attempts have been exhausted";

    /** Always `false`: a call is refused with this before anything is written. */
    readonly sent = false;
}

/**
 * Thrown when a reconnect iterator fails to iterate
 */
export class ReconnectIterationError extends SurrealError {
    override name = "ReconnectIterationError";
    override message = "The reconnect iterator failed to iterate";
}

/**
 * Thrown when an unexpected server response is received
 */
export class UnexpectedServerResponseError extends SurrealError {
    override name = "UnexpectedServerResponseError";
    readonly response: unknown;

    constructor(response: unknown) {
        super(`The server returned an unexpected response: ${JSON.stringify(response)}`);
        this.response = response;
    }
}

/**
 * Thrown when a streamed query answer cannot be trusted, either because the server speaks a
 * revision of the streaming protocol this SDK does not implement, or because the answer
 * contradicts itself - for instance a stream which ends having reported a different number of
 * statements than it delivered.
 *
 * A stream that fails this way has not been completed, whatever it had yielded by then.
 */
export class StreamProtocolError extends SurrealError {
    override name = "StreamProtocolError";
}

/**
 * Thrown when an unexpected connection error occurs
 */
export class UnexpectedConnectionError extends SurrealError {
    override name = "UnexpectedConnectionError";
    override message = "An unexpected connection error occurred";

    /**
     * Always `false`: this reports the connection failing, and a call is refused with it, while
     * the connection is unusable, before anything is written.
     */
    readonly sent = false;

    constructor(cause: unknown) {
        super();
        this.cause = cause;
    }
}

/**
 * Thrown when an engine is not supported
 */
export class UnsupportedEngineError extends SurrealError {
    override name = "UnsupportedEngineError";
    readonly engine: string;

    constructor(engine: string) {
        super(`The engine "${engine}" is not supported or configured`);
        this.engine = engine;
    }
}

/**
 * Thrown when there is no connection available
 */
export class ConnectionUnavailableError extends SurrealError {
    override name = "ConnectionUnavailableError";
    override message =
        "You must be connected to a SurrealDB instance before performing this operation";

    /** Always `false`: this is reported before anything is written, so repeating it is safe. */
    readonly sent = false;
}

/**
 * Thrown when there is no namespace and/or database selected
 */
export class MissingNamespaceDatabaseError extends SurrealError {
    override name = "MissingNamespaceDatabaseError";
    override message = "There is no namespace and/or database selected";
}

/**
 * Thrown when a connection to the server fails
 */
export class HttpConnectionError extends SurrealError {
    override name = "HttpConnectionError";

    readonly status: number;
    readonly statusText: string;
    readonly buffer: ArrayBuffer;

    constructor(message: string, status: number, statusText: string, buffer: ArrayBuffer) {
        super(`HTTP connection failed: ${message}`);
        this.status = status;
        this.statusText = statusText;
        this.buffer = buffer;
    }
}

// =========================================================== //
//                                                             //
//                   Server Error Hierarchy                     //
//                                                             //
// =========================================================== //

/**
 * Known error kinds returned by the SurrealDB server.
 * Use these constants for matching against `ServerError.kind`.
 */
export const ErrorKind = {
    Validation: "Validation",
    Configuration: "Configuration",
    Thrown: "Thrown",
    Query: "Query",
    Serialization: "Serialization",
    NotAllowed: "NotAllowed",
    NotFound: "NotFound",
    AlreadyExists: "AlreadyExists",
    Connection: "Connection",
    Internal: "Internal",
} as const;

/**
 * Union type of all known error kinds. The `kind` property on `ServerError`
 * is typed as `string` (not `ErrorKind`) to allow unknown kinds from newer
 * servers to pass through without loss.
 */
export type ErrorKind = (typeof ErrorKind)[keyof typeof ErrorKind];

export interface ServerErrorOptions {
    kind: string;
    code?: number;
    message: string;
    details?: Record<string, unknown> | null;
    cause?: ServerError | null;
}

// =========================================================== //
//  Typed error detail types (mirrors Rust `ErrorDetails` tree) //
// =========================================================== //

/**
 * Base shape for error details on the wire. All detail objects
 * follow the `{ kind, details? }` pattern.
 */
export interface ErrorDetail {
    readonly kind: string;
    readonly details?: Record<string, unknown>;
}

/** Auth failure details, nested inside `NotAllowedErrorDetail`. */
export type AuthErrorDetail =
    | { readonly kind: "TokenExpired" }
    | { readonly kind: "SessionExpired" }
    | { readonly kind: "InvalidAuth" }
    | { readonly kind: "UnexpectedAuth" }
    | { readonly kind: "MissingUserOrPass" }
    | { readonly kind: "NoSigninTarget" }
    | { readonly kind: "InvalidPass" }
    | { readonly kind: "TokenMakingFailed" }
    | { readonly kind: "InvalidSignup" }
    | { readonly kind: "InvalidRole"; readonly details: { readonly name: string } }
    | {
          readonly kind: "NotAllowed";
          readonly details: {
              readonly actor: string;
              readonly action: string;
              readonly resource: string;
          };
      };

/** Validation error details. */
export type ValidationErrorDetail =
    | { readonly kind: "Parse" }
    | { readonly kind: "InvalidRequest" }
    | { readonly kind: "InvalidParams" }
    | { readonly kind: "NamespaceEmpty" }
    | { readonly kind: "DatabaseEmpty" }
    | { readonly kind: "InvalidParameter"; readonly details: { readonly name: string } }
    | { readonly kind: "InvalidContent"; readonly details: { readonly value: string } }
    | { readonly kind: "InvalidMerge"; readonly details: { readonly value: string } };

/** Configuration error details. */
export type ConfigurationErrorDetail =
    | { readonly kind: "LiveQueryNotSupported" }
    | { readonly kind: "BadLiveQueryConfig" }
    | { readonly kind: "BadGraphqlConfig" };

/** Query error details. */
export type QueryErrorDetail =
    | { readonly kind: "NotExecuted" }
    | {
          readonly kind: "TimedOut";
          readonly details: {
              /**
               * The exceeded timeout. The binary protocols decode this to a `Duration`; a plain
               * `{ secs, nanos }` object is also accepted. Use `QueryError.timeout` to read it
               * as a `Duration` regardless.
               */
              readonly duration: Duration | { readonly secs: number; readonly nanos: number };
          };
      }
    | { readonly kind: "Cancelled" }
    | { readonly kind: "TransactionConflict" };

/** Serialization error details. */
export type SerializationErrorDetail =
    | { readonly kind: "Serialization" }
    | { readonly kind: "Deserialization" };

/** Not-allowed error details. */
export type NotAllowedErrorDetail =
    | { readonly kind: "Scripting" }
    | { readonly kind: "Auth"; readonly details: AuthErrorDetail }
    | { readonly kind: "Method"; readonly details: { readonly name: string } }
    | { readonly kind: "Function"; readonly details: { readonly name: string } }
    | { readonly kind: "Target"; readonly details: { readonly name: string } };

/** Not-found error details. */
export type NotFoundErrorDetail =
    | { readonly kind: "Method"; readonly details: { readonly name: string } }
    | { readonly kind: "Session"; readonly details: { readonly id: string | null } }
    | { readonly kind: "Table"; readonly details: { readonly name: string } }
    | { readonly kind: "Record"; readonly details: { readonly id: string } }
    | { readonly kind: "Namespace"; readonly details: { readonly name: string } }
    | { readonly kind: "Database"; readonly details: { readonly name: string } }
    | { readonly kind: "Transaction" };

/** Already-exists error details. */
export type AlreadyExistsErrorDetail =
    | { readonly kind: "Session"; readonly details: { readonly id: string } }
    | { readonly kind: "Table"; readonly details: { readonly name: string } }
    | { readonly kind: "Record"; readonly details: { readonly id: string } }
    | { readonly kind: "Namespace"; readonly details: { readonly name: string } }
    | { readonly kind: "Database"; readonly details: { readonly name: string } };

/** Connection error details. */
export type ConnectionErrorDetail =
    | { readonly kind: "Uninitialised" }
    | { readonly kind: "AlreadyConnected" };

// =========================================================== //
//  ServerError base class and subclasses                       //
// =========================================================== //

/**
 * Base class for all errors originating from the SurrealDB server.
 * Replaces the former `ResponseError` class.
 *
 * Server errors carry structured information:
 * - `kind` — the error category (e.g. `"NotAllowed"`, `"NotFound"`)
 * - `code` — legacy JSON-RPC numeric error code (0 when unavailable)
 * - `details` — kind-specific structured details from the server (`{ kind, details? }` format)
 * - `cause` — optional inner `ServerError` forming a recursive error chain
 *
 * The `cause` field mirrors Rust's `Option<Box<Error>>` — each error can
 * optionally wrap an inner error, creating a stack of structured errors.
 * It is set as the native `Error.cause` so that standard JS tooling
 * (Node.js, Chrome DevTools, debuggers) displays the full chain
 * automatically using the `[cause]:` format.
 *
 * Use `instanceof` on subclasses (e.g. `NotFoundError`, `NotAllowedError`)
 * for type-safe matching, or check the `kind` property directly.
 */
export class ServerError extends SurrealError {
    override get name(): string {
        return `ServerError [${this.kind}]`;
    }

    /** The structured error kind (e.g. "NotAllowed", "NotFound", "Internal") */
    readonly kind: string;

    /** Legacy JSON-RPC error code. 0 when not available (e.g. query result errors). */
    readonly code: number;

    /**
     * Kind-specific structured details using the `{ kind, details? }` wire format.
     * `undefined` when not provided by the server. Subclasses narrow this type
     * to their specific detail union (e.g. `NotAllowedErrorDetail`).
     */
    readonly details: ErrorDetail | undefined;

    /**
     * The inner server error that caused this one, if any.
     * Forms a recursive chain matching Rust's `cause: Option<Box<Error>>`.
     * Set as the native `Error.cause` for standard JS error chaining.
     */
    declare readonly cause: ServerError | undefined;

    constructor(options: ServerErrorOptions) {
        const innerCause = options.cause ?? undefined;
        super(options.message, innerCause ? { cause: innerCause } : undefined);
        this.kind = options.kind;
        this.code = options.code ?? 0;
        this.details = (options.details ?? undefined) as ErrorDetail | undefined;
        markSymbol(this, SERVER_ERROR_SYMBOL);
    }
}

/**
 * Server error: validation failure (parse error, invalid request/params, bad input).
 */
export class ValidationError extends ServerError {
    override readonly kind = "Validation" as const;
    declare readonly details: ValidationErrorDetail | undefined;
    override get name() {
        return "ValidationError";
    }

    /** True if this is a SurrealQL parse error. */
    get isParseError(): boolean {
        return this.details?.kind === "Parse";
    }

    /** The name of the invalid parameter, if applicable. */
    get parameterName(): string | undefined {
        if (this.details?.kind !== "InvalidParameter") return undefined;
        return this.details.details?.name;
    }
}

/**
 * Server error: feature or configuration not supported (live queries, GraphQL).
 */
export class ConfigurationError extends ServerError {
    override readonly kind = "Configuration" as const;
    declare readonly details: ConfigurationErrorDetail | undefined;
    override get name() {
        return "ConfigurationError";
    }

    /** True if live queries are not supported by the server configuration. */
    get isLiveQueryNotSupported(): boolean {
        return this.details?.kind === "LiveQueryNotSupported";
    }
}

/**
 * Server error: user-thrown error via THROW in SurrealQL.
 */
export class ThrownError extends ServerError {
    override readonly kind = "Thrown" as const;
    override get name() {
        return "ThrownError";
    }
}

/**
 * Server error: query execution failure (timeout, cancelled, not executed).
 */
export class QueryError extends ServerError {
    override readonly kind = "Query" as const;
    declare readonly details: QueryErrorDetail | undefined;
    override get name() {
        return "QueryError";
    }

    /** True if the query was not executed (e.g. due to a prior error in the batch). */
    get isNotExecuted(): boolean {
        return this.details?.kind === "NotExecuted";
    }

    /** True if the query timed out. */
    get isTimedOut(): boolean {
        return this.details?.kind === "TimedOut";
    }

    /** True if the query was cancelled. */
    get isCancelled(): boolean {
        return this.details?.kind === "Cancelled";
    }

    /**
     * True if the query failed due to a transaction conflict (a concurrent
     * transaction wrote to the same data). Such errors are safe to retry.
     */
    get isTransactionConflict(): boolean {
        return this.details?.kind === "TransactionConflict";
    }

    /**
     * The timeout which was exceeded, if this is a timeout error, or `undefined` otherwise.
     *
     * This is always a `Duration`, whichever engine or protocol received the error, so it can
     * be used as is, e.g. passed to `.timeout()` of a query builder.
     */
    get timeout(): Duration | undefined {
        if (this.details?.kind !== "TimedOut") return undefined;

        const duration = this.details.details?.duration;
        if (!duration) return undefined;
        if (duration instanceof Duration) return duration;

        return new Duration([duration.secs, duration.nanos]);
    }
}

/**
 * Server error: serialization or deserialization failure.
 */
export class SerializationError extends ServerError {
    override readonly kind = "Serialization" as const;
    declare readonly details: SerializationErrorDetail | undefined;
    override get name() {
        return "SerializationError";
    }

    /** True if this is a deserialization error (as opposed to serialization). */
    get isDeserialization(): boolean {
        return this.details?.kind === "Deserialization";
    }
}

/**
 * Server error: permission denied, method not allowed, function/scripting blocked.
 */
export class NotAllowedError extends ServerError {
    override readonly kind = "NotAllowed" as const;
    declare readonly details: NotAllowedErrorDetail | undefined;
    override get name() {
        return "NotAllowedError";
    }

    /** True if the auth token has expired. */
    get isTokenExpired(): boolean {
        return this.details?.kind === "Auth" && this.details.details?.kind === "TokenExpired";
    }

    /** True if authentication credentials are invalid. */
    get isInvalidAuth(): boolean {
        return this.details?.kind === "Auth" && this.details.details?.kind === "InvalidAuth";
    }

    /** True if scripting is blocked. */
    get isScriptingBlocked(): boolean {
        return this.details?.kind === "Scripting";
    }

    /** The method name that is not allowed, if applicable. */
    get methodName(): string | undefined {
        if (this.details?.kind !== "Method") return undefined;
        return this.details.details?.name;
    }

    /** The function name that is not allowed, if applicable. */
    get functionName(): string | undefined {
        if (this.details?.kind !== "Function") return undefined;
        return this.details.details?.name;
    }
}

/**
 * Server error: resource not found (table, record, namespace, method, etc.).
 */
export class NotFoundError extends ServerError {
    override readonly kind = "NotFound" as const;
    declare readonly details: NotFoundErrorDetail | undefined;
    override get name() {
        return "NotFoundError";
    }

    /** The table name that was not found, if applicable. */
    get tableName(): string | undefined {
        if (this.details?.kind !== "Table") return undefined;
        return this.details.details?.name;
    }

    /** The record ID that was not found, if applicable. */
    get recordId(): string | undefined {
        if (this.details?.kind !== "Record") return undefined;
        return this.details.details?.id;
    }

    /** The RPC method name that was not found, if applicable. */
    get methodName(): string | undefined {
        if (this.details?.kind !== "Method") return undefined;
        return this.details.details?.name;
    }

    /** The namespace name that was not found, if applicable. */
    get namespaceName(): string | undefined {
        if (this.details?.kind !== "Namespace") return undefined;
        return this.details.details?.name;
    }

    /** The database name that was not found, if applicable. */
    get databaseName(): string | undefined {
        if (this.details?.kind !== "Database") return undefined;
        return this.details.details?.name;
    }
}

/**
 * Server error: duplicate resource (record, table, namespace, etc.).
 */
export class AlreadyExistsError extends ServerError {
    override readonly kind = "AlreadyExists" as const;
    declare readonly details: AlreadyExistsErrorDetail | undefined;
    override get name() {
        return "AlreadyExistsError";
    }

    /** The record ID that already exists, if applicable. */
    get recordId(): string | undefined {
        if (this.details?.kind !== "Record") return undefined;
        return this.details.details?.id;
    }

    /** The table name that already exists, if applicable. */
    get tableName(): string | undefined {
        if (this.details?.kind !== "Table") return undefined;
        return this.details.details?.name;
    }
}

/**
 * Server error: unexpected or unknown internal error.
 * Also used as the fallback for unrecognized `kind` strings from newer servers.
 */
export class InternalError extends ServerError {
    override readonly kind = "Internal" as const;
    override get name() {
        return "InternalError";
    }
}

/**
 * @deprecated Use `ServerError` instead. This alias exists for backward compatibility.
 */
export const ResponseError = ServerError;

/**
 * Thrown when authentication fails
 */
export class AuthenticationError extends SurrealError {
    override name = "AuthenticationError";
    override message = "Authentication did not succeed";

    constructor(cause: unknown) {
        super();
        this.cause = cause;
    }
}

/**
 * Thrown when the `authentication` resolver provided to `connect()` throws, or returns
 * something which is not a token, authentication details, or `null`. The underlying
 * problem is available as the `cause`.
 *
 * The message deliberately does not repeat the cause, nor anything which was returned,
 * as either may contain credentials.
 *
 * When the resolver is evaluated for a request, the request is not sent and the state of
 * the session is left as it was.
 */
export class AuthResolverError extends AuthenticationError {
    override name = "AuthResolverError";
    override message = "The authentication resolver did not provide usable credentials";
}

/**
 * Thrown when a live subscription fails to listen
 */
export class LiveSubscriptionError extends SurrealError {
    override name = "LiveSubscriptionError";

    constructor(messageOrCause?: string | unknown) {
        if (typeof messageOrCause === "string") {
            super(messageOrCause);
        } else {
            super("Live subscription failed to listen");
            this.cause = messageOrCause;
        }
    }
}

/**
 * Thrown by the iteration of a live subscription whose buffer was bounded with
 * `.buffer(capacity, "error")` and filled up, because the reader fell behind.
 *
 * The notifications held when it filled up are read first; this error follows them. Nothing
 * after it is delivered to that iteration, as a notification has been lost.
 */
export class LiveOverflowError extends SurrealError {
    override name = "LiveOverflowError";

    /** The capacity which was exceeded */
    readonly capacity: number;

    constructor(capacity: number) {
        super(
            `A live subscription received more than ${capacity} notifications before they were read`,
        );
        this.capacity = capacity;
    }
}

/**
 * Thrown when the version of the remote datastore is not supported
 */
export class UnsupportedVersionError extends SurrealError {
    override name = "UnsupportedVersionError";

    readonly version: string;
    readonly minimum: string;
    readonly maximum: string;

    constructor(version: string, minimum: string, maximum: string) {
        super(
            `The version "${version}" reported by the engine is not supported by this library, expected a version that satisfies >= ${minimum} < ${maximum}`,
        );
        this.version = version;
        this.minimum = minimum;
        this.maximum = maximum;
    }
}

/**
 * Thrown when a SurrealQL expression fails to compute
 */
export class ExpressionError extends SurrealError {
    override name = "ExpressionError";

    constructor(messageOrCause?: string | unknown) {
        if (typeof messageOrCause === "string") {
            super(messageOrCause);
        } else {
            super("Failed to parse invalid expression");
            this.cause = messageOrCause;
        }
    }
}

/**
 * Thrown when one or more subscribers throw an error
 */
export class PublishError extends SurrealError {
    override name = "PublishError";
    override message = "One or more subscribers threw an error:";

    /**
     * The errors thrown by the subscribers, as published. A subscriber that
     * publishes to its own subscribers can contribute a nested `PublishError`.
     */
    readonly causes: unknown[];

    /**
     * The errors thrown by the subscribers, with nested `PublishError`s
     * replaced by their own leaf causes.
     */
    readonly leafCauses: unknown[];

    constructor(causes: unknown[]) {
        super();
        this.causes = causes;
        this.leafCauses = causes.flatMap((cause) =>
            cause instanceof PublishError ? cause.leafCauses : [cause],
        );

        for (const cause of this.leafCauses) {
            this.message += `\n  - ${cause instanceof Error ? cause.message : cause}`;
        }
    }
}

/**
 * Thrown when a feature is not supported by the current engine
 */
export class UnsupportedFeatureError extends SurrealError {
    override name = "UnsupportedFeatureError";

    readonly feature: Feature;

    constructor(feature: Feature) {
        super(`The configured engine does not support the feature: ${feature.name}`);
        this.feature = feature;
    }
}

/**
 * Thrown when a feature is not available in the used version of SurrealDB
 */
export class UnavailableFeatureError extends SurrealError {
    override name = "UnavailableFeatureError";

    readonly feature: Feature;
    readonly version: string;

    constructor(feature: Feature, version: string) {
        super(
            `The version of SurrealDB (${version}) does not support the feature: ${feature.name} (>= ${feature.sinceVersion} < ${feature.untilVersion})`,
        );
        this.feature = feature;
        this.version = version;
    }
}

/**
 * Thrown when a session is invalid
 */
export class InvalidSessionError extends SurrealError {
    override name = "InvalidSessionError";
    override message = "The provided session is invalid";

    readonly session: Session;

    constructor(session: Session) {
        super(`Invalid session: ${session}`);
        this.session = session;
    }
}

/**
 * Thrown when a value did not match the schema it was checked against, which is a client side
 * check and happens before a request is sent (for arguments and request bodies), or after a
 * response was received (for results and response bodies). Use `instanceof` to tell it from the
 * `ValidationError` of the server.
 */
export class SchemaValidationError extends SurrealError {
    override name = "SchemaValidationError";

    /** What was being validated, such as `arguments for fn::add`. */
    readonly subject: string;
    /** Every issue the schema reported, with the path of the failing value. */
    readonly issues: ReadonlyArray<StandardSchemaV1.Issue>;

    constructor(subject: string, issues: ReadonlyArray<StandardSchemaV1.Issue>) {
        const lines = issues.map((issue) => {
            const path = issue.path
                ?.map((segment) => String(typeof segment === "object" ? segment.key : segment))
                .join(".");

            return `  - ${path ? `${path}: ` : ""}${issue.message}`;
        });

        super(
            `Invalid ${subject}: ${issues.length} validation error${
                issues.length === 1 ? "" : "s"
            }\n${lines.join("\n")}`,
        );
        this.subject = subject;
        this.issues = issues;
    }
}

/**
 * Thrown when an API request was unsuccessful
 */
export class UnsuccessfulApiError extends SurrealError {
    override name = "UnsuccessfulApiError";

    readonly path: string;
    readonly method: string;
    readonly response: ApiResponse<unknown>;

    constructor(path: string, method: string, response: ApiResponse<unknown>) {
        super(`The ${method.toUpperCase()} ${path} request failed with status ${response.status}`);
        this.path = path;
        this.method = method;
        this.response = response;
    }
}

/**
 * Thrown when an import was executed, but some of its statements did not apply.
 *
 * An import is not transactional: each statement is applied on its own, and the import carries on
 * past one which fails, so every statement which is not reported here was applied. Reported by
 * SurrealDB 3.1 and later over HTTP and WebSocket connections, which answer an import with the
 * statements which failed.
 */
export class ImportError extends SurrealError {
    override name = "ImportError";

    /** The statements which failed, as server errors, up to the first hundred */
    readonly failures: ServerError[];

    /** How many statements failed */
    readonly failed: number;

    constructor(failures: ServerError[], failed: number) {
        const count = `${failed} ${failed === 1 ? "statement" : "statements"}`;
        const first = failures[0]?.message;

        super(
            first === undefined
                ? `${count} of the import failed`
                : `${count} of the import failed. The first failed with: ${first}`,
            failures[0] ? { cause: failures[0] } : undefined,
        );
        this.failures = failures;
        this.failed = failed;
    }
}

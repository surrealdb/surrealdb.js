/**
 * Every error the client can fail with, as a tagged value.
 *
 * Each tag says whether the request reached the server. The `delivery` table below holds that
 * answer for every tag, and does not compile unless every tag has an entry.
 */
import { Duration } from "@surrealdb/sqon";
import * as Data from "effect/Data";
import type * as EffectDuration from "effect/Duration";

// ---------------------------------------------------------------------------------------------
// Before the server: nothing was sent
// ---------------------------------------------------------------------------------------------

/** Dial or protocol negotiation failed. No call was sent. */
export class SurrealConnectError extends Data.TaggedError("SurrealConnectError")<{
    readonly attempts: number;
    readonly cause: unknown;
}> {}

/** The server's version is outside the supported range. Only the version check was sent. */
export class SurrealUnsupportedVersionError extends Data.TaggedError(
    "SurrealUnsupportedVersionError",
)<{ readonly version: string; readonly minimum: string; readonly maximum: string }> {}

/**
 * Why there is no connection to send a call on.
 *
 * - `closed`: the client is closed.
 * - `reconnect-exhausted`: reconnecting gave up.
 * - `startup-failed`: the client started in the background and its start failed (decision 23).
 *   No call is sent after it, so none is sent unauthenticated.
 */
export type UnavailableReason = "closed" | "reconnect-exhausted" | "startup-failed";

/**
 * There is no connection to send the call on, and it was not written. Not sent. For
 * `startup-failed`, `cause` is the error the layer would have failed with under the default
 * start; for the other reasons there is none.
 */
export class SurrealConnectionUnavailableError extends Data.TaggedError(
    "SurrealConnectionUnavailableError",
)<{ readonly reason: UnavailableReason; readonly cause?: StartupFailure }> {}

/** The features that depend on the server's version. The gates are those of 2.2.2. */
export const serverFeatures = [
    "sessions",
    "api",
    "refresh-tokens",
    "transactions",
    "surreal-ml",
    "query-streaming",
    "sql-dialects",
    "query-trace",
    "import-failures",
] as const;
export type ServerFeature = (typeof serverFeatures)[number];

/**
 * This server's version cannot do this. Not sent. What a transport cannot do is not an error: it
 * is a capability the transport's layer does not provide, and the call does not compile.
 */
export class SurrealUnsupportedFeatureError extends Data.TaggedError(
    "SurrealUnsupportedFeatureError",
)<{ readonly feature: ServerFeature; readonly version: string }> {}

/**
 * Why a call was used where it cannot work.
 *
 * - `function-in-transaction`: a native function cannot participate in a transaction.
 * - `transaction-ended`: a call or a stream of a transaction ran after the transaction ended
 *   (decision 33).
 * - `other-connection`: a capability in the context belongs to another connection than the
 *   client's (decision 30).
 * - `session-closed`: a call of a session ran after the session was closed.
 */
export const usageReasons = [
    "function-in-transaction",
    "transaction-ended",
    "other-connection",
    "session-closed",
] as const;
export type UsageReason = (typeof usageReasons)[number];

/** The call was used where it cannot work, such as a transaction's handle after its end. Not sent. */
export class SurrealUsageError extends Data.TaggedError("SurrealUsageError")<{
    readonly reason: UsageReason;
}> {}

/** A value failed the strict wire check or a request decoder. Not sent. */
export class SurrealEncodeError extends Data.TaggedError("SurrealEncodeError")<{
    readonly path: string;
    readonly cause: unknown;
}> {}

/**
 * An expression could not be written: `expr` was given one that says it cannot be, or that threw.
 * Nothing was sent. 2.2.2 threw `ExpressionError`.
 */
export class SurrealExpressionError extends Data.TaggedError("SurrealExpressionError")<{
    readonly reason: string;
    readonly cause: unknown;
}> {}

/** The application's own credentials provider failed. Not sent. */
export class SurrealAuthResolverError extends Data.TaggedError("SurrealAuthResolverError")<{
    readonly cause: unknown;
}> {}

// ---------------------------------------------------------------------------------------------
// Sent or not: the error says which
// ---------------------------------------------------------------------------------------------

/**
 * The request timeout passed. `sent` says whether the call had been written. It is the answer the
 * connection machine gave when the call was withdrawn, so it cannot disagree with what happened.
 *
 * The parameter is `const`, so `new SurrealTimeoutError({ sent: false })` keeps the literal
 * wherever it is written. A timeout built from a boolean that is not known is not a member of
 * any failure union: the code that builds one must branch on the machine's answer.
 */
export class SurrealTimeoutError<const Sent extends boolean = boolean> extends Data.TaggedError(
    "SurrealTimeoutError",
)<{ readonly sent: Sent }> {
    constructor(fields: { readonly sent: Sent }) {
        super(fields);
        // `sent` is what `deliveryOf` reads, so it cannot be rewritten after the error is made,
        // through a mutable view or otherwise.
        Object.defineProperty(this, "sent", {
            value: fields.sent,
            writable: false,
            configurable: false,
            enumerable: true,
        });
    }
}

// ---------------------------------------------------------------------------------------------
// Sent, and no answer came: the outcome is unknown
// ---------------------------------------------------------------------------------------------

/**
 * The RPC methods the client sends, as 2.2.2 sends them. A record operation is a `query`, and so
 * are `LIVE SELECT` and `KILL`.
 */
export const rpcMethods = [
    "ping",
    "version",
    "info",
    "use",
    "signup",
    "signin",
    "authenticate",
    "refresh",
    "revoke",
    "invalidate",
    "reset",
    "let",
    "unset",
    "query",
    "run",
    "query_stream",
    "query_cancel",
    "gql",
    "pgsql",
    "mysql",
    "begin",
    "commit",
    "cancel",
    "attach",
    "detach",
    "sessions",
] as const;
export type RpcMethod = (typeof rpcMethods)[number];

/** The call was written and its connection then ended. Sent. The outcome is unknown. */
export class SurrealCallTerminatedError extends Data.TaggedError("SurrealCallTerminatedError")<{
    readonly method: RpcMethod;
    readonly reason: "disconnected" | "closed";
}> {}

/**
 * A request to one of the server's HTTP endpoints beside `/rpc`, such as `/import`, was sent and
 * then failed below HTTP, or its transport closed. Sent. The outcome is unknown.
 */
export class SurrealEndpointTerminatedError extends Data.TaggedError(
    "SurrealEndpointTerminatedError",
)<{
    readonly path: string;
    readonly reason: "disconnected" | "closed";
}> {}

/**
 * A transport's failure of a call that was written and not answered: every member of
 * `TransportFailure` whose delivery is `outcome-unknown`, and a timeout that was sent. What a
 * commit that was not acknowledged can have as its cause. Written out, not read from the table,
 * which names the class below; `typecheck/client/errors.ts` (`outcomeUnknownCauses`) checks the
 * two agree.
 */
export type OutcomeUnknownCause =
    | SurrealCallTerminatedError
    | SurrealTimeoutError<true>
    | SurrealProtocolError
    | SurrealHttpError;

/**
 * A commit was written and not acknowledged. Read back before trying again. The cause is the
 * failure of a call that was written: a timeout that was never sent cannot be given here.
 */
export class SurrealTransactionOutcomeUnknownError extends Data.TaggedError(
    "SurrealTransactionOutcomeUnknownError",
)<{ readonly cause: OutcomeUnknownCause }> {}

/**
 * Why the client could not read the server's frame.
 *
 * - `unreadable-frame`: the frame could not be decoded at all.
 * - `unexpected-answer`: the frame was read, and its answer is not one the call can have.
 * - `broken-stream`: the frames of a streamed query came out of order or did not end, so the
 *   answer cannot be trusted.
 */
export const protocolReasons = ["unreadable-frame", "unexpected-answer", "broken-stream"] as const;
export type ProtocolReason = (typeof protocolReasons)[number];

/** The server sent a frame the client could not read. Sent. The outcome is unknown. */
export class SurrealProtocolError extends Data.TaggedError("SurrealProtocolError")<{
    readonly reason: ProtocolReason;
    readonly cause: unknown;
}> {}

/** An HTTP transport failure outside the RPC envelope. Sent. The outcome is unknown. */
export class SurrealHttpError extends Data.TaggedError("SurrealHttpError")<{
    readonly status: number;
    /** The answer's status text, as 2.2.2's `HttpConnectionError#statusText`, when it has one. */
    readonly statusText?: string;
    readonly body: string;
    /**
     * How long the server asked the caller to wait before trying again, from the answer's
     * `Retry-After` header, as seconds or a date. Absent when the answer had no such header or
     * one that could not be read. The call is not sent again for it: it may have run.
     */
    readonly retryAfter?: EffectDuration.Duration;
}> {}

// ---------------------------------------------------------------------------------------------
// Answered by the server
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// What the server says about an error, by kind. These are the unions of 2.2.2
// (`packages/sdk/src/errors.ts`), which mirror the server's own tree of error details.
//
// The reader of a frame keeps a detail only when it is one of these, with the fields its kind
// has, and gives `undefined` otherwise: a detail of a kind this version does not know, from a
// newer server, is not passed on under a type that does not describe it.
// ---------------------------------------------------------------------------------------------

/** Why a sign-in, a sign-up or a token was refused. */
export type AuthDetail =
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

export type ValidationDetail =
    | { readonly kind: "Parse" }
    | { readonly kind: "InvalidRequest" }
    | { readonly kind: "InvalidParams" }
    | { readonly kind: "NamespaceEmpty" }
    | { readonly kind: "DatabaseEmpty" }
    | { readonly kind: "InvalidParameter"; readonly details: { readonly name: string } }
    | { readonly kind: "InvalidContent"; readonly details: { readonly value: string } }
    | { readonly kind: "InvalidMerge"; readonly details: { readonly value: string } };

export type ConfigurationDetail =
    | { readonly kind: "LiveQueryNotSupported" }
    | { readonly kind: "BadLiveQueryConfig" }
    | { readonly kind: "BadGraphqlConfig" };

/** What the server says about a query that failed as a whole. */
export type QueryDetail =
    | { readonly kind: "NotExecuted" }
    | {
          readonly kind: "TimedOut";
          /** The timeout that passed. The binary formats give a `Duration`, JSON the plain form. */
          readonly details: {
              readonly duration: Duration | { readonly secs: number; readonly nanos: number };
          };
      }
    | { readonly kind: "Cancelled" }
    | { readonly kind: "TransactionConflict" };

export type SerializationDetail =
    | { readonly kind: "Serialization" }
    | { readonly kind: "Deserialization" };

export type NotAllowedDetail =
    | { readonly kind: "Scripting" }
    | { readonly kind: "Auth"; readonly details: AuthDetail }
    | { readonly kind: "Method"; readonly details: { readonly name: string } }
    | { readonly kind: "Function"; readonly details: { readonly name: string } }
    | { readonly kind: "Target"; readonly details: { readonly name: string } };

export type NotFoundDetail =
    | { readonly kind: "Method"; readonly details: { readonly name: string } }
    | { readonly kind: "Session"; readonly details: { readonly id: string | null } }
    | { readonly kind: "Table"; readonly details: { readonly name: string } }
    | { readonly kind: "Record"; readonly details: { readonly id: string } }
    | { readonly kind: "Namespace"; readonly details: { readonly name: string } }
    | { readonly kind: "Database"; readonly details: { readonly name: string } }
    | { readonly kind: "Transaction" };

export type AlreadyExistsDetail =
    | { readonly kind: "Session"; readonly details: { readonly id: string } }
    | { readonly kind: "Table"; readonly details: { readonly name: string } }
    | { readonly kind: "Record"; readonly details: { readonly id: string } }
    | { readonly kind: "Namespace"; readonly details: { readonly name: string } }
    | { readonly kind: "Database"; readonly details: { readonly name: string } };

export type ServerConnectionDetail =
    | { readonly kind: "Uninitialised" }
    | { readonly kind: "AlreadyConnected" };

/**
 * The detail of a kind for which 2.2.2 has no union: a thrown error and an internal one. It has
 * the shape every detail has on the wire, and nothing more is known of it.
 */
export interface OpenDetail {
    readonly kind: string;
    readonly details?: Readonly<Record<string, unknown>>;
}

interface AuthenticationFields {
    /** Why, when the server said, as one of the kinds it uses. */
    readonly details: AuthDetail | undefined;
    readonly message: string;
}

/** The server rejected a sign-in, sign-up or token. Sent. */
export class SurrealAuthenticationError extends Data.TaggedError(
    "SurrealAuthenticationError",
)<AuthenticationFields> {
    /** The original refusal when mapped by the SDK. Kept out of diagnostic output. */
    declare readonly serverError?: SurrealNotAllowedError | SurrealNotFoundError;

    constructor(
        fields: AuthenticationFields,
        serverError?: SurrealNotAllowedError | SurrealNotFoundError,
    ) {
        super(fields);
        if (serverError !== undefined)
            Object.defineProperty(this, "serverError", { value: serverError });
    }
}

/** The server's answer did not fit the decoder. Sent, and the statement ran. */
/**
 * An import ran, and some of its statements did not apply. An import is not transactional: each
 * statement is applied on its own and the import carries on past one that fails, so every
 * statement not reported here was applied. SurrealDB 3.1 and later report them, answering 422.
 * Answered.
 */
export class SurrealImportError extends Data.TaggedError("SurrealImportError")<{
    /** The statements that failed, as the server's errors, up to the first hundred. */
    readonly failures: ReadonlyArray<ServerFailure>;
    /** How many statements failed. */
    readonly failed: number;
}> {}

export class SurrealDecodeError extends Data.TaggedError("SurrealDecodeError")<{
    readonly statement: number;
    readonly cause: unknown;
}> {}

/**
 * A custom API endpoint answered with a status outside 200 to 299, to a call that asked for its
 * body alone (`value: true`). Sent, and answered: the endpoint ran. It carries the whole response.
 */
export class SurrealUnsuccessfulApiError extends Data.TaggedError("SurrealUnsuccessfulApiError")<{
    readonly path: string;
    readonly method: string;
    readonly status: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: unknown;
}> {}

/**
 * A live query ended. Events already buffered are delivered first. Its delivery is that of the
 * `LIVE SELECT` that started the query, which the server answered: whatever ended the stream,
 * an overflow of the local buffer included, came after.
 */
export class SurrealLiveClosedError extends Data.TaggedError("SurrealLiveClosedError")<{
    readonly reason: "killed" | "disconnected" | "overflow" | "restart-failed";
    readonly cause: unknown;
}> {}

/**
 * The fields of the server's ten error kinds. All mean the request was received. In a query with
 * several statements, statements before the failing one may have been applied.
 */
export interface ServerFields<Detail> {
    readonly code: number;
    readonly message: string;
    readonly details: Detail | undefined;
    readonly statement: number | undefined;
    /**
     * What the server gave as the error's cause, and its cause in turn, as 2.2.2 parsed the
     * wire's `cause` into a chain (`internal/parse-error.ts:92-99`). Absent when it gave none.
     */
    readonly cause?: ServerErrorCause | undefined;
}

/**
 * One cause of a server's error, read from the wire's `cause`: its kind, which is `Internal` when
 * the server named none, its message, never read for meaning, its detail, and its own cause.
 */
export interface ServerErrorCause {
    readonly kind: string;
    readonly message: string;
    readonly details: OpenDetail | undefined;
    readonly cause: ServerErrorCause | undefined;
}

/** The cause of an error on the wire, as 2.2.2's `RpcErrorCause`: what `ServerErrorCause` reads. */
export interface RpcErrorCause {
    readonly kind?: string;
    readonly message: string;
    readonly details?: Readonly<Record<string, unknown>> | null;
    readonly cause?: RpcErrorCause | null;
}

export class SurrealValidationError extends Data.TaggedError("SurrealValidationError")<
    ServerFields<ValidationDetail>
> {}

export class SurrealConfigurationError extends Data.TaggedError("SurrealConfigurationError")<
    ServerFields<ConfigurationDetail>
> {}

export class SurrealThrownError extends Data.TaggedError("SurrealThrownError")<
    ServerFields<OpenDetail>
> {}

export class SurrealQueryError extends Data.TaggedError("SurrealQueryError")<
    ServerFields<QueryDetail>
> {}

export class SurrealSerializationError extends Data.TaggedError("SurrealSerializationError")<
    ServerFields<SerializationDetail>
> {}

export class SurrealNotAllowedError extends Data.TaggedError("SurrealNotAllowedError")<
    ServerFields<NotAllowedDetail>
> {
    /** Decoded kind, including the legacy code fallback. */
    declare readonly kind: "NotAllowed";

    constructor(fields: ServerFields<NotAllowedDetail>) {
        super(fields);
        Object.defineProperty(this, "kind", {
            value: "NotAllowed",
            enumerable: false,
            writable: false,
        });
    }
}

export class SurrealNotFoundError extends Data.TaggedError("SurrealNotFoundError")<
    ServerFields<NotFoundDetail>
> {
    /** Decoded kind, including the legacy code fallback. */
    declare readonly kind: "NotFound";

    constructor(fields: ServerFields<NotFoundDetail>) {
        super(fields);
        Object.defineProperty(this, "kind", {
            value: "NotFound",
            enumerable: false,
            writable: false,
        });
    }
}

export class SurrealAlreadyExistsError extends Data.TaggedError("SurrealAlreadyExistsError")<
    ServerFields<AlreadyExistsDetail>
> {}

export class SurrealServerConnectionError extends Data.TaggedError("SurrealServerConnectionError")<
    ServerFields<ServerConnectionDetail>
> {}

/**
 * The server's internal error, and the error of any kind this version does not know. `kind` is
 * the kind as the server sent it, which is open: a newer server can send one not listed here.
 */
export class SurrealServerInternalError extends Data.TaggedError("SurrealServerInternalError")<
    ServerFields<OpenDetail> & { readonly kind: string }
> {}

// ---------------------------------------------------------------------------------------------
// Unions
// ---------------------------------------------------------------------------------------------

/**
 * What a transport can fail a call with. The timeout is two members, one for each value of
 * `sent`, so that a check of `sent` narrows the error.
 */
export type TransportFailure =
    | SurrealConnectionUnavailableError
    | SurrealCallTerminatedError
    | SurrealTimeoutError<true>
    | SurrealTimeoutError<false>
    | SurrealEncodeError
    | SurrealProtocolError
    | SurrealHttpError;

/** The server's ten error kinds. */
export type ServerFailure =
    | SurrealValidationError
    | SurrealConfigurationError
    | SurrealThrownError
    | SurrealQueryError
    | SurrealSerializationError
    | SurrealNotAllowedError
    | SurrealNotFoundError
    | SurrealAlreadyExistsError
    | SurrealServerConnectionError
    | SurrealServerInternalError;

/** What an ordinary call can fail with. */
export type CallFailure = TransportFailure | ServerFailure | SurrealUsageError;

/** What a sign-in, a sign-up or a token check can fail with. The credentials are already in hand. */
export type SignInFailure = CallFailure | SurrealAuthenticationError;

/** What opening a session can fail with. Its credentials may come from a provider. */
export type SessionFailure =
    | SignInFailure
    | SurrealAuthResolverError
    | SurrealUnsupportedFeatureError;

/** What building the client's layer can fail with. */
export type StartupFailure =
    | SurrealConnectError
    | SurrealUnsupportedVersionError
    | SurrealAuthenticationError
    | SurrealAuthResolverError;

/** Every error the client can fail with. */
export type SurrealError =
    | CallFailure
    | SurrealConnectError
    | SurrealUnsupportedVersionError
    | SurrealUnsupportedFeatureError
    | SurrealAuthResolverError
    | SurrealAuthenticationError
    | SurrealDecodeError
    | SurrealTransactionOutcomeUnknownError
    | SurrealLiveClosedError
    | SurrealUnsuccessfulApiError
    | SurrealEndpointTerminatedError
    | SurrealImportError
    | SurrealExpressionError;

// ---------------------------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------------------------

/**
 * Whether the request was carried out, and so whether sending it again is safe.
 *
 * - `never-sent`: the server did not carry it out. Either it was not written, or it was and the
 *   server refused it before it ran anything: a server that does not stream refuses
 *   `query_stream` so, and the transport then gives `SurrealUnsupportedFeatureError`. Sending it
 *   again is safe.
 * - `outcome-unknown`: it was written and no answer came, so it may have been carried out.
 * - `answered`: the server answered.
 */
export type Delivery = "never-sent" | "outcome-unknown" | "answered";

/** The tags whose delivery is one fixed answer: every tag but the timeout. */
type FixedDelivery = {
    readonly [Tag in Exclude<SurrealError["_tag"], "SurrealTimeoutError">]: Delivery;
};

/**
 * The delivery of every tag. The `satisfies` clause rejects this table unless it has exactly one
 * entry for every tag in `SurrealError`, each a delivery, and the timeout alone left to its
 * `sent` field. The table is frozen, so a mutable view of it cannot change what `deliveryOf`
 * answers.
 */
export const delivery = Object.freeze({
    SurrealConnectError: "never-sent",
    SurrealUnsupportedVersionError: "never-sent",
    SurrealConnectionUnavailableError: "never-sent",
    SurrealUnsupportedFeatureError: "never-sent",
    SurrealUsageError: "never-sent",
    SurrealEncodeError: "never-sent",
    SurrealAuthResolverError: "never-sent",
    SurrealExpressionError: "never-sent",
    SurrealTimeoutError: "by-sent-field",
    SurrealCallTerminatedError: "outcome-unknown",
    SurrealEndpointTerminatedError: "outcome-unknown",
    SurrealTransactionOutcomeUnknownError: "outcome-unknown",
    SurrealProtocolError: "outcome-unknown",
    SurrealHttpError: "outcome-unknown",
    SurrealAuthenticationError: "answered",
    SurrealDecodeError: "answered",
    SurrealImportError: "answered",
    SurrealLiveClosedError: "answered",
    SurrealUnsuccessfulApiError: "answered",
    SurrealValidationError: "answered",
    SurrealConfigurationError: "answered",
    SurrealThrownError: "answered",
    SurrealQueryError: "answered",
    SurrealSerializationError: "answered",
    SurrealNotAllowedError: "answered",
    SurrealNotFoundError: "answered",
    SurrealAlreadyExistsError: "answered",
    SurrealServerConnectionError: "answered",
    SurrealServerInternalError: "answered",
} as const satisfies FixedDelivery & { readonly SurrealTimeoutError: "by-sent-field" });

/**
 * Whether the request behind this error reached the server. It also takes a timeout whose `sent`
 * is not known to the compiler, which is a member of no union, and reads the field when it runs.
 */
export const deliveryOf = (error: SurrealError | SurrealTimeoutError): Delivery => {
    if (error._tag === "SurrealTimeoutError") return error.sent ? "outcome-unknown" : "never-sent";
    // A call of the client's start that failed is reported as `SurrealConnectError` with that
    // call's error as its cause: the cause says whether it was written.
    if (error._tag === "SurrealConnectError" && hasDelivery(error.cause)) {
        return deliveryOf(error.cause);
    }
    return delivery[error._tag];
};

/**
 * True for a value whose tag is in the delivery table: what `deliveryOf` reads the cause of a
 * failed start by. It reads the tag alone, so it is not the guard a caller narrows with, which
 * is `isSurrealError` below.
 */
const hasDelivery = (value: unknown): value is SurrealError | SurrealTimeoutError =>
    typeof value === "object" &&
    value !== null &&
    "_tag" in value &&
    typeof value._tag === "string" &&
    Object.hasOwn(delivery, value._tag);

/**
 * One of the client's errors, as run time knows it: a timeout's `sent` is a `boolean` here, and
 * `deliveryOf` reads it.
 */
export type AnySurrealError = SurrealError | SurrealTimeoutError;

/** The class of every tag. The `satisfies` clause rejects the table unless it names each tag once. */
const errorClasses = {
    SurrealConnectError,
    SurrealUnsupportedVersionError,
    SurrealConnectionUnavailableError,
    SurrealUnsupportedFeatureError,
    SurrealUsageError,
    SurrealEncodeError,
    SurrealAuthResolverError,
    SurrealTimeoutError,
    SurrealCallTerminatedError,
    SurrealEndpointTerminatedError,
    SurrealImportError,
    SurrealTransactionOutcomeUnknownError,
    SurrealProtocolError,
    SurrealHttpError,
    SurrealAuthenticationError,
    SurrealDecodeError,
    SurrealLiveClosedError,
    SurrealUnsuccessfulApiError,
    SurrealValidationError,
    SurrealConfigurationError,
    SurrealThrownError,
    SurrealQueryError,
    SurrealSerializationError,
    SurrealNotAllowedError,
    SurrealNotFoundError,
    SurrealAlreadyExistsError,
    SurrealServerConnectionError,
    SurrealServerInternalError,
    SurrealExpressionError,
} as const satisfies {
    readonly [Tag in SurrealError["_tag"]]: abstract new (
        ...args: never
    ) => { readonly _tag: Tag };
};

const classes: ReadonlyArray<abstract new (...args: never) => AnySurrealError> =
    Object.values(errorClasses);

/**
 * True when a value is one of the client's errors: an instance of a class this entry exports. A
 * look-alike object with a `_tag` is not one.
 *
 * Code that holds a failure as `unknown`, as a library does that wraps the client's failure in an
 * error of its own, narrows it here and then reads `deliveryOf`, so it keeps whether the request
 * reached the server without naming every class:
 *
 * ```ts
 * const delivery = isSurrealError(cause) ? deliveryOf(cause) : undefined;
 * ```
 *
 * A value that is not the client's has no delivery: nothing says whether a request was sent for
 * it, so `deliveryOf` does not take one (decision 32).
 */
export const isSurrealError = (value: unknown): value is AnySurrealError =>
    classes.some((errorClass) => value instanceof errorClass);

/** A query error whose detail is a transaction conflict. */
export type TransactionConflict = SurrealQueryError & {
    readonly details: { readonly kind: "TransactionConflict" };
};

/**
 * True when the server reports a transaction conflict: the transaction that failed was not
 * applied. Any statement can raise it.
 *
 * Trying again is safe for a call that is one transaction: the body of `withTransaction`, a
 * `transaction([...])` batch, or a query of one statement. It is not for a query of several
 * statements that are not one transaction: the statements before the failing one may have been
 * applied, and trying again applies them twice. And the database undoes only its own writes: a
 * body of `withTransaction` that does anything else, such as call another service, does it again
 * when it is tried again.
 */
export const isTransactionConflict = (error: unknown): error is TransactionConflict =>
    error instanceof SurrealQueryError && error.details?.kind === "TransactionConflict";

/**
 * The timeout that passed, of a query error whose detail is `TimedOut`, as 2.2.2's
 * `QueryError#timeout`: always a `Duration`, made of the plain `{ secs, nanos }` when the server
 * sent that form. `undefined` for any other error or value.
 */
export const timeoutOf = (error: unknown): Duration | undefined => {
    if (!(error instanceof SurrealQueryError) || error.details?.kind !== "TimedOut") {
        return undefined;
    }
    const duration = error.details.details.duration;
    return duration instanceof Duration ? duration : new Duration([duration.secs, duration.nanos]);
};

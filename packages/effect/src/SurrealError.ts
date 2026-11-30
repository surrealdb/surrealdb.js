/**
 * The one failure type of `@surrealdb/effect`.
 *
 * Every rejection of the 2.x client becomes either a {@link SurrealError}, whose `reason` says what
 * happened, or a defect, for a programming error. The 2.x error is kept as each reason's `cause`.
 *
 * @module
 */
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { isSurrealError as isSdkError, isServerError as isSdkServerError } from "surrealdb";

const TypeId = "~@surrealdb/effect/SurrealError" as const;
const ReasonTypeId = "~@surrealdb/effect/SurrealError/Reason" as const;

/**
 * Whether a request reached the server before it failed.
 *
 * - `"never-sent"`: it never left the client, so repeating it is safe.
 * - `"outcome-unknown"`: it may have been received, and a write may have been applied.
 */
export const Delivery = Schema.Literals(["never-sent", "outcome-unknown"]);
export type Delivery = typeof Delivery.Type;

const ReasonFields = {
    cause: Schema.Defect(),
    message: Schema.optional(Schema.String),
};

/**
 * The server answered with an error. `kind` is the 2.x `ServerError.kind`, or `HTTP <status>` for a
 * request an HTTP endpoint refused, such as an import it could not read.
 */
export class ServerError extends Schema.TaggedError<ServerError>(
    "@surrealdb/effect/SurrealError/ServerError",
)("ServerError", { ...ReasonFields, kind: Schema.String }) {
    readonly [ReasonTypeId] = ReasonTypeId;

    /** A conflict with a concurrent transaction: running the transaction again is safe. */
    get isTransactionConflict(): boolean {
        return detailKind(this.cause) === "TransactionConflict";
    }

    get isRetryable(): boolean {
        return this.isTransactionConflict;
    }
}

/**
 * A credential was refused (`refused`), the credentials Effect of the layer failed (`resolver`), or
 * renewing the session's token failed (`renewal`).
 */
export class AuthenticationError extends Schema.TaggedError<AuthenticationError>(
    "@surrealdb/effect/SurrealError/AuthenticationError",
)("AuthenticationError", {
    ...ReasonFields,
    stage: Schema.Literals(["refused", "resolver", "renewal"]),
}) {
    readonly [ReasonTypeId] = ReasonTypeId;

    get isRetryable(): boolean {
        return false;
    }
}

/** The request got no answer because of the connection. */
export class ConnectionError extends Schema.TaggedError<ConnectionError>(
    "@surrealdb/effect/SurrealError/ConnectionError",
)("ConnectionError", { ...ReasonFields, delivery: Delivery }) {
    readonly [ReasonTypeId] = ReasonTypeId;

    get isRetryable(): boolean {
        return this.delivery === "never-sent";
    }
}

/** A builder's `.requestTimeout(ms)`, or the connection's `requestTimeout`, ran out. */
export class TimeoutError extends Schema.TaggedError<TimeoutError>(
    "@surrealdb/effect/SurrealError/TimeoutError",
)("TimeoutError", { ...ReasonFields, delivery: Delivery }) {
    readonly [ReasonTypeId] = ReasonTypeId;

    get isRetryable(): boolean {
        return this.delivery === "never-sent";
    }
}

/** The server answered with something the protocol does not allow. */
export class ProtocolError extends Schema.TaggedError<ProtocolError>(
    "@surrealdb/effect/SurrealError/ProtocolError",
)("ProtocolError", ReasonFields) {
    readonly [ReasonTypeId] = ReasonTypeId;

    get isRetryable(): boolean {
        return false;
    }
}

/** The engine, or the version of the server, cannot do what was asked. */
export class UnsupportedError extends Schema.TaggedError<UnsupportedError>(
    "@surrealdb/effect/SurrealError/UnsupportedError",
)("UnsupportedError", ReasonFields) {
    readonly [ReasonTypeId] = ReasonTypeId;

    get isRetryable(): boolean {
        return false;
    }
}

/** An answer did not match a Schema: the one given to this package, or to 2.x `returns()`. */
export class DecodeError extends Schema.TaggedError<DecodeError>(
    "@surrealdb/effect/SurrealError/DecodeError",
)("DecodeError", ReasonFields) {
    readonly [ReasonTypeId] = ReasonTypeId;

    get isRetryable(): boolean {
        return false;
    }
}

/** Statements of an import failed. */
export class ImportError extends Schema.TaggedError<ImportError>(
    "@surrealdb/effect/SurrealError/ImportError",
)("ImportError", ReasonFields) {
    readonly [ReasonTypeId] = ReasonTypeId;

    get isRetryable(): boolean {
        return false;
    }
}

/** A user-defined API answered with an unsuccessful status. */
export class ApiError extends Schema.TaggedError<ApiError>(
    "@surrealdb/effect/SurrealError/ApiError",
)("ApiError", ReasonFields) {
    readonly [ReasonTypeId] = ReasonTypeId;

    get isRetryable(): boolean {
        return false;
    }
}

/**
 * A live query could not be registered or listened to, or, with `capacity` set, a reader fell more
 * than `capacity` notifications behind a live query bounded to fail on overflow.
 */
export class LiveQueryError extends Schema.TaggedError<LiveQueryError>(
    "@surrealdb/effect/SurrealError/LiveQueryError",
)("LiveQueryError", { ...ReasonFields, capacity: Schema.optional(Schema.Number) }) {
    readonly [ReasonTypeId] = ReasonTypeId;

    get isRetryable(): boolean {
        return false;
    }
}

export const SurrealErrorReason = Schema.Union([
    ServerError,
    AuthenticationError,
    ConnectionError,
    TimeoutError,
    ProtocolError,
    UnsupportedError,
    DecodeError,
    ImportError,
    ApiError,
    LiveQueryError,
]);
export type SurrealErrorReason = typeof SurrealErrorReason.Type;

/**
 * The failure of every operation of this package. Match on `reason._tag`, and retry with
 * `Effect.retry({ while: (error) => error.isRetryable })`.
 */
export class SurrealError extends Schema.TaggedError<SurrealError>(
    "@surrealdb/effect/SurrealError",
)("SurrealError", { reason: SurrealErrorReason }) {
    readonly [TypeId] = TypeId;

    override readonly cause = this.reason;

    override get message(): string {
        return this.reason.message || this.reason._tag;
    }

    /** Whether repeating what failed is safe: a transaction conflict, or a request never sent */
    get isRetryable(): boolean {
        return this.reason.isRetryable;
    }
}

/** Whether a value is a {@link SurrealError} */
export const isSurrealError = (u: unknown): u is SurrealError => Predicate.hasProperty(u, TypeId);

const detailKind = (error: unknown): string | undefined => {
    const details = Predicate.hasProperty(error, "details") ? error.details : undefined;
    return Predicate.hasProperty(details, "kind") && typeof details.kind === "string"
        ? details.kind
        : undefined;
};

const nameOf = (error: unknown): string | undefined =>
    Predicate.hasProperty(error, "name") && typeof error.name === "string" ? error.name : undefined;

const messageOf = (error: unknown): string | undefined =>
    Predicate.hasProperty(error, "message") ? String(error.message) : undefined;

/** Whether a 2.x error says the request was sent: `sent` on `CallTerminatedError` and the like */
const deliveryOf = (error: unknown): Delivery =>
    Predicate.hasProperty(error, "sent") && error.sent === false ? "never-sent" : "outcome-unknown";

const httpStatus = (error: unknown): number =>
    Predicate.hasProperty(error, "status") && typeof error.status === "number" ? error.status : 0;

const of = (reason: SurrealErrorReason) => new SurrealError({ reason });

/** Options of {@link fromSdkError} */
export interface FromSdkOptions {
    /** The call signs in, so a `NotAllowed` with an `Auth` detail is a refused credential */
    readonly auth?: boolean;
}

/**
 * Sorts a 2.x rejection into a {@link SurrealError}, or `undefined` for a programming error.
 *
 * 2.x errors are recognised with `isSurrealError` and `isServerError`, and told apart by `name`,
 * so that this holds when the application installs more than one copy of `surrealdb`.
 */
export const fromSdkError = (
    error: unknown,
    context: FromSdkOptions = {},
): SurrealError | undefined => {
    const base = { cause: error, message: messageOf(error) };

    if (isSdkServerError(error)) {
        if (context.auth && error.kind === "NotAllowed" && detailKind(error) === "Auth") {
            return of(new AuthenticationError({ ...base, stage: "refused" }));
        }
        return of(new ServerError({ ...base, kind: error.kind }));
    }

    if (isSdkError(error)) {
        switch (nameOf(error)) {
            case "AuthResolverError":
                // A credential resolved for a request which could not be is never sent
                return of(new AuthenticationError({ ...base, stage: "resolver" }));
            case "AuthenticationError":
                return of(new AuthenticationError({ ...base, stage: "renewal" }));
            case "HttpConnectionError":
                // An HTTP endpoint which refused the request answered it: nothing was applied
                if (httpStatus(error) >= 400 && httpStatus(error) < 500) {
                    return of(new ServerError({ ...base, kind: `HTTP ${httpStatus(error)}` }));
                }
                return of(new ConnectionError({ ...base, delivery: deliveryOf(error) }));
            case "ConnectionUnavailableError":
            case "CallTerminatedError":
            case "ReconnectExhaustionError":
            case "UnexpectedConnectionError":
                return of(new ConnectionError({ ...base, delivery: deliveryOf(error) }));
            case "UnexpectedServerResponseError":
            case "StreamProtocolError":
                return of(new ProtocolError(base));
            case "UnsupportedFeatureError":
            case "UnavailableFeatureError":
            case "UnsupportedVersionError":
            case "UnsupportedEngineError":
                return of(new UnsupportedError(base));
            case "SchemaValidationError":
                return of(new DecodeError(base));
            case "ImportError":
                return of(new ImportError(base));
            case "UnsuccessfulApiError":
                return of(new ApiError(base));
            case "LiveSubscriptionError":
                return of(new LiveQueryError(base));
            case "LiveOverflowError":
                return of(
                    new LiveQueryError({
                        ...base,
                        capacity: Predicate.hasProperty(error, "capacity")
                            ? Number(error.capacity)
                            : undefined,
                    }),
                );
            default:
                // ExpressionError, SurrealSqonError, MissingNamespaceDatabaseError,
                // InvalidSessionError, PublishError, ReconnectIterationError
                return undefined;
        }
    }

    // The TimeoutError of `AbortSignal.timeout()`, which a request timeout aborts with
    if (nameOf(error) === "TimeoutError") {
        return of(new TimeoutError({ ...base, delivery: deliveryOf(error) }));
    }

    return undefined;
};

/** Fails with the {@link SurrealError} of a 2.x rejection, or dies with a programming error */
export const fromSdk =
    (context: FromSdkOptions = {}) =>
    (error: unknown): Effect.Effect<never, SurrealError> => {
        const failure = fromSdkError(error, context);
        return failure ? Effect.fail(failure) : Effect.die(error);
    };

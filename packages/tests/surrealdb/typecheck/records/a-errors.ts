/**
 * Type tests of the error rows of `v3/PARITY.md`: each 2.2.2 error class and detail type, and the
 * 3.0 form its row names. Each is imported from `surrealdb` and used, so removing the export, a
 * reason or a field fails this file. Each constant is named after the 2.2.2 name. Nothing runs.
 */

import {
    type AlreadyExistsDetail,
    type AuthDetail,
    type ConfigurationDetail,
    type NotAllowedDetail,
    type NotFoundDetail,
    type OpenDetail,
    type QueryDetail,
    type SerializationDetail,
    type ServerConnectionDetail,
    type ServerFailure,
    type ServerFields,
    SurrealAlreadyExistsError,
    SurrealAuthenticationError,
    SurrealAuthResolverError,
    SurrealCallTerminatedError,
    SurrealConfigurationError,
    SurrealConnectError,
    SurrealConnectionUnavailableError,
    SurrealDecodeError,
    SurrealEncodeError,
    type SurrealError,
    SurrealExpressionError,
    SurrealLiveClosedError,
    SurrealNotAllowedError,
    SurrealNotFoundError,
    SurrealProtocolError,
    SurrealQueryError,
    SurrealSerializationError,
    SurrealServerInternalError,
    SurrealThrownError,
    SurrealUnsupportedFeatureError,
    SurrealUnsupportedVersionError,
    SurrealUsageError,
    SurrealValidationError,
    type ValidationDetail,
} from "@surrealdb/effect";
import type { Types } from "effect";

type DetailOf<E> = E extends { readonly details: infer D } ? D : never;
const server = { code: 1, message: "m", details: undefined, statement: 0 } as const;

/** Every tag of 3.0 together: the union a caller matches on. */
export const SurrealErrorUnion: ReadonlyArray<SurrealError> = [
    new SurrealUsageError({ reason: "session-closed" }),
    new SurrealConnectError({ attempts: 1, cause: undefined }),
];

/** The codec's error became two tags, by where the value failed. */
export const SurrealSqonError: ReadonlyArray<SurrealError> = [
    new SurrealEncodeError({ path: "params[0]", cause: undefined }),
    new SurrealProtocolError({ reason: "unreadable-frame", cause: undefined }),
];

export const CallTerminatedError: SurrealError = new SurrealCallTerminatedError({
    method: "query",
    reason: "disconnected",
});

export const ReconnectExhaustionError: SurrealError = new SurrealConnectionUnavailableError({
    reason: "reconnect-exhausted",
});

export const UnexpectedServerResponseError: SurrealError = new SurrealProtocolError({
    reason: "unexpected-answer",
    cause: undefined,
});

export const StreamProtocolError: SurrealError = new SurrealProtocolError({
    reason: "broken-stream",
    cause: undefined,
});

/** What failed is the `cause`, kept as it was. */
export const UnexpectedConnectionError: {
    readonly cause: Types.Equals<SurrealConnectError["cause"], unknown>;
    readonly error: SurrealError;
} = {
    cause: true,
    error: new SurrealConnectError({ attempts: 3, cause: new Error("refused") }),
};

export const ConnectionUnavailableError: SurrealError = new SurrealConnectionUnavailableError({
    reason: "closed",
});

/** One tag for each of the server's kinds: the ten tags of `ServerFailure`. */
export const ErrorKind: Types.Equals<
    ServerFailure["_tag"],
    | "SurrealValidationError"
    | "SurrealConfigurationError"
    | "SurrealThrownError"
    | "SurrealQueryError"
    | "SurrealSerializationError"
    | "SurrealNotAllowedError"
    | "SurrealNotFoundError"
    | "SurrealAlreadyExistsError"
    | "SurrealServerConnectionError"
    | "SurrealServerInternalError"
> = true;

export const ServerErrorOptions: Types.Equals<
    keyof ServerFields<OpenDetail>,
    "code" | "message" | "details" | "statement" | "cause"
> = true;

export const ErrorDetail: OpenDetail = { kind: "Custom", details: { any: 1 } };
/** A detail of a kind the client does not know: its kind, and its fields read-only, if it has any. */
export const ErrorDetailShape: Types.Equals<
    OpenDetail,
    { readonly kind: string; readonly details?: Readonly<Record<string, unknown>> }
> = true;

export const AuthErrorDetail: Types.Equals<
    DetailOf<SurrealAuthenticationError>,
    AuthDetail | undefined
> = true;
export const ValidationErrorDetail: Types.Equals<
    DetailOf<SurrealValidationError>,
    ValidationDetail | undefined
> = true;
export const ConfigurationErrorDetail: Types.Equals<
    DetailOf<SurrealConfigurationError>,
    ConfigurationDetail | undefined
> = true;
export const QueryErrorDetail: Types.Equals<
    DetailOf<SurrealQueryError>,
    QueryDetail | undefined
> = true;
export const SerializationErrorDetail: Types.Equals<
    DetailOf<SurrealSerializationError>,
    SerializationDetail | undefined
> = true;
export const NotAllowedErrorDetail: Types.Equals<
    DetailOf<SurrealNotAllowedError>,
    NotAllowedDetail | undefined
> = true;
export const NotFoundErrorDetail: Types.Equals<
    DetailOf<SurrealNotFoundError>,
    NotFoundDetail | undefined
> = true;
export const AlreadyExistsErrorDetail: Types.Equals<
    DetailOf<SurrealAlreadyExistsError>,
    AlreadyExistsDetail | undefined
> = true;
export const ConnectionErrorDetail: Types.Equals<
    DetailOf<Extract<ServerFailure, { readonly _tag: "SurrealServerConnectionError" }>>,
    ServerConnectionDetail | undefined
> = true;

/** Each of the ten is a `ServerFailure`, built from the server's fields. */
export const ServerError: ReadonlyArray<ServerFailure> = [
    new SurrealValidationError(server),
    new SurrealThrownError(server),
];

export const ValidationError: ServerFailure = new SurrealValidationError(server);
export const ConfigurationError: ServerFailure = new SurrealConfigurationError(server);
export const ThrownError: ServerFailure = new SurrealThrownError(server);
export const QueryError: ServerFailure = new SurrealQueryError(server);
export const SerializationError: ServerFailure = new SurrealSerializationError(server);
export const NotAllowedError: ServerFailure = new SurrealNotAllowedError(server);
export const NotFoundError: ServerFailure = new SurrealNotFoundError(server);
export const AlreadyExistsError: ServerFailure = new SurrealAlreadyExistsError(server);
export const InternalError: ServerFailure = new SurrealServerInternalError({
    ...server,
    kind: "Internal",
});

export const AuthenticationError: SurrealError = new SurrealAuthenticationError({
    details: undefined,
    message: "m",
});
export const AuthResolverError: SurrealError = new SurrealAuthResolverError({ cause: undefined });

/** The reason a live query ended, as one of four. */
export const LiveSubscriptionError: {
    readonly reason: Types.Equals<
        SurrealLiveClosedError["reason"],
        "killed" | "disconnected" | "overflow" | "restart-failed"
    >;
    readonly error: SurrealError;
} = { reason: true, error: new SurrealLiveClosedError({ reason: "killed", cause: undefined }) };

export const UnsupportedVersionError: SurrealError = new SurrealUnsupportedVersionError({
    version: "1.0.0",
    minimum: "2.0.0",
    maximum: "4.0.0",
});
export const ExpressionError: SurrealError = new SurrealExpressionError({
    reason: "threw",
    cause: undefined,
});
export const UnavailableFeatureError: SurrealError = new SurrealUnsupportedFeatureError({
    feature: "sessions",
    version: "2.1.0",
});
export const InvalidSessionError: SurrealError = new SurrealUsageError({
    reason: "session-closed",
});
export const SchemaValidationError: SurrealError = new SurrealDecodeError({
    statement: 0,
    cause: undefined,
});

// @ts-expect-error a usage error has one of its reasons, and "invalid-session" is not one
export const noInvalidSession = new SurrealUsageError({ reason: "invalid-session" });

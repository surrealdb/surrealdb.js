/**
 * Type tests of the errors (decisions 25 and 32). Nothing here runs.
 *
 * The equality assertions fail when a tag is added to a union or removed from one, so the test,
 * the documentation and the callers change together.
 */

import {
    type AlreadyExistsDetail,
    type AnySurrealError,
    type AuthDetail,
    type CallFailure,
    type ConfigurationDetail,
    type Delivery,
    type delivery,
    deliveryOf,
    isSurrealError,
    isTransactionConflict,
    type NotAllowedDetail,
    type NotFoundDetail,
    type OpenDetail,
    type OutcomeUnknownCause,
    type ProtocolReason,
    type QueryDetail,
    type RpcMethod,
    type SerializationDetail,
    type ServerConnectionDetail,
    type ServerFailure,
    type ServerFeature,
    type SessionFailure,
    type SignInFailure,
    type StartupFailure,
    SurrealAlreadyExistsError,
    SurrealAuthenticationError,
    SurrealCallTerminatedError,
    SurrealConfigurationError,
    SurrealConnectionUnavailableError,
    type SurrealError,
    SurrealNotAllowedError,
    SurrealNotFoundError,
    SurrealProtocolError,
    SurrealQueryError,
    SurrealSerializationError,
    SurrealServerConnectionError,
    type SurrealServerInternalError,
    type SurrealThrownError,
    SurrealTimeoutError,
    SurrealTransactionOutcomeUnknownError,
    SurrealUnsupportedFeatureError,
    SurrealUsageError,
    SurrealValidationError,
    type TransportFailure,
    type UnavailableReason,
    type UsageReason,
    type ValidationDetail,
} from "@surrealdb/effect";
import { Effect, type Types } from "effect";

type TransportTags =
    | "SurrealConnectionUnavailableError"
    | "SurrealCallTerminatedError"
    | "SurrealTimeoutError"
    | "SurrealEncodeError"
    | "SurrealProtocolError"
    | "SurrealHttpError";
type ServerTags =
    | "SurrealValidationError"
    | "SurrealConfigurationError"
    | "SurrealThrownError"
    | "SurrealQueryError"
    | "SurrealSerializationError"
    | "SurrealNotAllowedError"
    | "SurrealNotFoundError"
    | "SurrealAlreadyExistsError"
    | "SurrealServerConnectionError"
    | "SurrealServerInternalError";
type OtherTags =
    | "SurrealUsageError"
    | "SurrealConnectError"
    | "SurrealUnsupportedVersionError"
    | "SurrealUnsupportedFeatureError"
    | "SurrealAuthResolverError"
    | "SurrealAuthenticationError"
    | "SurrealDecodeError"
    | "SurrealTransactionOutcomeUnknownError"
    | "SurrealLiveClosedError"
    | "SurrealUnsuccessfulApiError"
    | "SurrealEndpointTerminatedError"
    | "SurrealImportError"
    | "SurrealExpressionError";

type TagsWith<Kind> = {
    [Tag in keyof typeof delivery]: (typeof delivery)[Tag] extends Kind ? Tag : never;
}[keyof typeof delivery];

declare const failing: Effect.Effect<number, CallFailure>;
declare const anyError: SurrealError;

// ---- The unions are exact.

export const exact: {
    readonly transport: Types.Equals<TransportFailure["_tag"], TransportTags>;
    readonly server: Types.Equals<ServerFailure["_tag"], ServerTags>;
    readonly call: Types.Equals<
        CallFailure["_tag"],
        TransportTags | ServerTags | "SurrealUsageError"
    >;
    readonly signIn: Types.Equals<
        SignInFailure["_tag"],
        TransportTags | ServerTags | "SurrealUsageError" | "SurrealAuthenticationError"
    >;
    readonly session: Types.Equals<
        SessionFailure["_tag"],
        | TransportTags
        | ServerTags
        | "SurrealUsageError"
        | "SurrealAuthenticationError"
        | "SurrealAuthResolverError"
        | "SurrealUnsupportedFeatureError"
    >;
    readonly timeoutIsTwoMembers: Types.Equals<
        Extract<TransportFailure, { readonly _tag: "SurrealTimeoutError" }>,
        SurrealTimeoutError<true> | SurrealTimeoutError<false>
    >;
    readonly startup: Types.Equals<
        StartupFailure["_tag"],
        | "SurrealConnectError"
        | "SurrealUnsupportedVersionError"
        | "SurrealAuthenticationError"
        | "SurrealAuthResolverError"
    >;
    readonly every: Types.Equals<SurrealError["_tag"], TransportTags | ServerTags | OtherTags>;
    readonly features: Types.Equals<
        ServerFeature,
        | "sessions"
        | "api"
        | "refresh-tokens"
        | "transactions"
        | "surreal-ml"
        | "query-streaming"
        | "sql-dialects"
        | "query-trace"
        | "import-failures"
    >;
} = {
    transport: true,
    server: true,
    call: true,
    signIn: true,
    session: true,
    timeoutIsTwoMembers: true,
    startup: true,
    every: true,
    features: true,
};

// ---- Every tag has a delivery, and the table agrees with the documentation.

export const deliveries: {
    readonly everyTag: Types.Equals<keyof typeof delivery, SurrealError["_tag"]>;
    readonly answer: Types.Equals<ReturnType<typeof deliveryOf>, Delivery>;
    readonly neverSent: Types.Equals<
        TagsWith<"never-sent">,
        | "SurrealConnectError"
        | "SurrealUnsupportedVersionError"
        | "SurrealConnectionUnavailableError"
        | "SurrealUnsupportedFeatureError"
        | "SurrealUsageError"
        | "SurrealEncodeError"
        | "SurrealAuthResolverError"
        | "SurrealExpressionError"
    >;
    readonly outcomeUnknown: Types.Equals<
        TagsWith<"outcome-unknown">,
        | "SurrealCallTerminatedError"
        | "SurrealEndpointTerminatedError"
        | "SurrealTransactionOutcomeUnknownError"
        | "SurrealProtocolError"
        | "SurrealHttpError"
    >;
    readonly bySentField: Types.Equals<TagsWith<"by-sent-field">, "SurrealTimeoutError">;
    readonly answered: Types.Equals<
        TagsWith<"answered">,
        | ServerTags
        | "SurrealAuthenticationError"
        | "SurrealDecodeError"
        | "SurrealImportError"
        | "SurrealLiveClosedError"
        | "SurrealUnsuccessfulApiError"
    >;
} = {
    everyTag: true,
    answer: true,
    neverSent: true,
    outcomeUnknown: true,
    bySentField: true,
    answered: true,
};

export const classified: Delivery = deliveryOf(anyError);

// A timeout whose `sent` the compiler does not know is still classified, when it runs.
declare const bareTimeout: SurrealTimeoutError;
export const classifiedTimeout: Delivery = deliveryOf(bareTimeout);

// @ts-expect-error only an error of the SDK has a delivery
export const notOurs = deliveryOf(new Error("boom"));

// ---- A failure held as `unknown` is narrowed by the entry's own guard, and only then classified.

declare const cause: unknown;

export const guarded: {
    readonly narrows: Types.Equals<
        typeof isSurrealError,
        (value: unknown) => value is AnySurrealError
    >;
    readonly everyError: Types.Equals<AnySurrealError, SurrealError | SurrealTimeoutError>;
} = { narrows: true, everyError: true };

/** What a library that wraps the client's failure keeps of it: its delivery, when it is the client's. */
export const keptDelivery: Delivery | undefined = isSurrealError(cause)
    ? deliveryOf(cause)
    : undefined;

export const keptTag: SurrealError["_tag"] | undefined = isSurrealError(cause)
    ? cause._tag
    : undefined;

// @ts-expect-error a value that was not narrowed has no delivery
export const notNarrowed = deliveryOf(cause);

// ---- A tag that cannot occur cannot be caught, and a caught tag leaves the union.

export const narrowed: Effect.Effect<
    number,
    Exclude<CallFailure, SurrealTimeoutError>
> = failing.pipe(Effect.catchTag("SurrealTimeoutError", () => Effect.succeed(0)));

export const impossible = failing.pipe(
    // @ts-expect-error a call cannot fail with a live-query error
    Effect.catchTag("SurrealLiveClosedError", () => Effect.succeed(0)),
);

// @ts-expect-error adding a tag to a union is a change this line must be told about
export const drift: Types.Equals<CallFailure["_tag"], TransportTags | ServerTags> = true;

// ---- An error cannot say something about delivery that did not happen.

const neverSent = new SurrealTimeoutError({ sent: false });
const wasSent = new SurrealTimeoutError({ sent: true });
const cut = new SurrealCallTerminatedError({ method: "commit", reason: "disconnected" });

export const honest = [
    new SurrealTransactionOutcomeUnknownError({ cause: wasSent }),
    new SurrealTransactionOutcomeUnknownError({ cause: cut }),
];

// @ts-expect-error a commit whose timeout was never sent has a known outcome: nothing happened
export const dishonest = new SurrealTransactionOutcomeUnknownError({ cause: neverSent });

declare const eitherWay: SurrealTimeoutError;
// @ts-expect-error a timeout that may not have been sent is not proof that the commit was
export const unproven = new SurrealTransactionOutcomeUnknownError({ cause: eitherWay });

// A timeout written inline keeps its literal, so it is a member of the union.
export const inline: Array<SurrealError> = [
    new SurrealTimeoutError({ sent: false }),
    new SurrealTimeoutError({ sent: true }),
];
export const inlineFailure: Effect.Effect<never, CallFailure> = Effect.fail(
    new SurrealTimeoutError({ sent: false }),
);

declare const notKnown: boolean;
// @ts-expect-error a timeout must say which: the code that builds one branches on the answer
export const undecided: SurrealError = new SurrealTimeoutError({ sent: notKnown });

// A timeout taken from a failure is one of two members, so a check of `sent` narrows it.
type Timeout = Extract<TransportFailure, { readonly _tag: "SurrealTimeoutError" }>;
export const proven = (timeout: Timeout) =>
    timeout.sent ? new SurrealTransactionOutcomeUnknownError({ cause: timeout }) : undefined;

export const stillUnproven = (timeout: Timeout) =>
    timeout.sent
        ? undefined
        : // @ts-expect-error in this branch the timeout is the one that was not sent
          new SurrealTransactionOutcomeUnknownError({ cause: timeout });

export const retried: Effect.Effect<
    number,
    Exclude<CallFailure, SurrealTimeoutError<false>>
> = failing.pipe(
    Effect.catchTag("SurrealTimeoutError", (timeout) =>
        timeout.sent ? Effect.fail(timeout) : Effect.succeed(0),
    ),
);

// @ts-expect-error a timeout says whether it was sent
export const silent = new SurrealTimeoutError({});

// ---- Only a feature that depends on the server's version can be reported as unsupported.

export const versioned = new SurrealUnsupportedFeatureError({
    feature: "sessions",
    version: "2.2.2",
});

export const transportFeature = new SurrealUnsupportedFeatureError({
    // @ts-expect-error what a transport cannot do is a missing capability, not this error
    feature: "live",
    version: "3.0.0",
});

// ---- The conflict predicate narrows to the one error it is true for.

export const conflict = (error: unknown): "TransactionConflict" | undefined =>
    isTransactionConflict(error) ? error.details.kind : undefined;

export const notNarrowedWithoutIt = (error: SurrealQueryError) =>
    // @ts-expect-error a query error may carry no detail, until the predicate has said it does
    error.details.kind;

// @ts-expect-error an error is built with its fields
export const fieldless = new SurrealUsageError();

export const unknownDetail = new SurrealQueryError({
    code: 1,
    message: "x",
    // @ts-expect-error a detail outside the documented kinds cannot be given
    details: { kind: "Other" },
    statement: 0,
});

// ---- Every field that names a member of a known set has that set's type (decision 25 and the
// ---- first item of the reviewer's checklist). The server's details are the unions of 2.2.2.

type DetailOf<E> = E extends { readonly details: infer D } ? D : never;

export const details: {
    readonly validation: Types.Equals<
        DetailOf<SurrealValidationError>,
        ValidationDetail | undefined
    >;
    readonly configuration: Types.Equals<
        DetailOf<SurrealConfigurationError>,
        ConfigurationDetail | undefined
    >;
    readonly thrown: Types.Equals<DetailOf<SurrealThrownError>, OpenDetail | undefined>;
    readonly query: Types.Equals<DetailOf<SurrealQueryError>, QueryDetail | undefined>;
    readonly serialization: Types.Equals<
        DetailOf<SurrealSerializationError>,
        SerializationDetail | undefined
    >;
    readonly notAllowed: Types.Equals<
        DetailOf<SurrealNotAllowedError>,
        NotAllowedDetail | undefined
    >;
    readonly notFound: Types.Equals<DetailOf<SurrealNotFoundError>, NotFoundDetail | undefined>;
    readonly alreadyExists: Types.Equals<
        DetailOf<SurrealAlreadyExistsError>,
        AlreadyExistsDetail | undefined
    >;
    readonly serverConnection: Types.Equals<
        DetailOf<SurrealServerConnectionError>,
        ServerConnectionDetail | undefined
    >;
    readonly internal: Types.Equals<DetailOf<SurrealServerInternalError>, OpenDetail | undefined>;
    readonly authentication: Types.Equals<
        DetailOf<SurrealAuthenticationError>,
        AuthDetail | undefined
    >;
    readonly usage: Types.Equals<
        UsageReason,
        "function-in-transaction" | "transaction-ended" | "other-connection" | "session-closed"
    >;
    readonly protocol: Types.Equals<
        ProtocolReason,
        "unreadable-frame" | "unexpected-answer" | "broken-stream"
    >;
    readonly method: Types.Equals<SurrealCallTerminatedError["method"], RpcMethod>;
    readonly methods: Types.Equals<
        RpcMethod,
        | "ping"
        | "version"
        | "info"
        | "use"
        | "signup"
        | "signin"
        | "authenticate"
        | "refresh"
        | "revoke"
        | "invalidate"
        | "reset"
        | "let"
        | "unset"
        | "query"
        | "run"
        | "query_stream"
        | "query_cancel"
        | "gql"
        | "pgsql"
        | "mysql"
        | "begin"
        | "commit"
        | "cancel"
        | "attach"
        | "detach"
        | "sessions"
    >;
    // The kinds of each detail, as 2.2.2 has them, so that one added or removed fails here.
    readonly validationKinds: Types.Equals<
        ValidationDetail["kind"],
        | "Parse"
        | "InvalidRequest"
        | "InvalidParams"
        | "NamespaceEmpty"
        | "DatabaseEmpty"
        | "InvalidParameter"
        | "InvalidContent"
        | "InvalidMerge"
    >;
    readonly configurationKinds: Types.Equals<
        ConfigurationDetail["kind"],
        "LiveQueryNotSupported" | "BadLiveQueryConfig" | "BadGraphqlConfig"
    >;
    readonly queryKinds: Types.Equals<
        QueryDetail["kind"],
        "NotExecuted" | "TimedOut" | "Cancelled" | "TransactionConflict"
    >;
    readonly serializationKinds: Types.Equals<
        SerializationDetail["kind"],
        "Serialization" | "Deserialization"
    >;
    readonly notAllowedKinds: Types.Equals<
        NotAllowedDetail["kind"],
        "Scripting" | "Auth" | "Method" | "Function" | "Target"
    >;
    readonly notFoundKinds: Types.Equals<
        NotFoundDetail["kind"],
        "Method" | "Session" | "Table" | "Record" | "Namespace" | "Database" | "Transaction"
    >;
    readonly alreadyExistsKinds: Types.Equals<
        AlreadyExistsDetail["kind"],
        "Session" | "Table" | "Record" | "Namespace" | "Database"
    >;
    readonly serverConnectionKinds: Types.Equals<
        ServerConnectionDetail["kind"],
        "Uninitialised" | "AlreadyConnected"
    >;
    readonly authKinds: Types.Equals<
        AuthDetail["kind"],
        | "TokenExpired"
        | "SessionExpired"
        | "InvalidAuth"
        | "UnexpectedAuth"
        | "MissingUserOrPass"
        | "NoSigninTarget"
        | "InvalidPass"
        | "TokenMakingFailed"
        | "InvalidSignup"
        | "InvalidRole"
        | "NotAllowed"
    >;
    readonly timedOutCarriesItsDuration: Types.Equals<
        Extract<QueryDetail, { readonly kind: "TimedOut" }>["details"]["duration"] extends infer D
            ? D extends { readonly secs: number }
                ? "plain"
                : "Duration"
            : never,
        "plain" | "Duration"
    >;
} = {
    validation: true,
    configuration: true,
    thrown: true,
    query: true,
    serialization: true,
    notAllowed: true,
    notFound: true,
    alreadyExists: true,
    serverConnection: true,
    internal: true,
    authentication: true,
    usage: true,
    protocol: true,
    method: true,
    methods: true,
    validationKinds: true,
    configurationKinds: true,
    queryKinds: true,
    serializationKinds: true,
    notAllowedKinds: true,
    notFoundKinds: true,
    alreadyExistsKinds: true,
    serverConnectionKinds: true,
    authKinds: true,
    timedOutCarriesItsDuration: true,
};

const server = { code: 1, message: "x", statement: 0 } as const;

// @ts-expect-error a usage error gives one of its reasons, not free text
export const freeUsageReason = new SurrealUsageError({ reason: "it ended" });

export const freeProtocolReason = new SurrealProtocolError({
    // @ts-expect-error a protocol error gives one of its reasons, not free text
    reason: "garbled",
    cause: undefined,
});

export const freeMethod = new SurrealCallTerminatedError({
    // @ts-expect-error a terminated call names an RPC method the client sends
    method: "select",
    reason: "closed",
});

export const freeValidationKind = new SurrealValidationError({
    ...server,
    // @ts-expect-error a validation detail is one of the server's kinds
    details: { kind: "Typo" },
});

export const parameterWithoutName = new SurrealValidationError({
    ...server,
    // @ts-expect-error a detail that has fields has them all
    details: { kind: "InvalidParameter" },
});

export const timedOutWithoutDuration = new SurrealQueryError({
    ...server,
    // @ts-expect-error a timed-out query says which timeout passed
    details: { kind: "TimedOut" },
});

export const notAllowedAsNotFound = new SurrealNotAllowedError({
    ...server,
    // @ts-expect-error a not-allowed detail is not a not-found one
    details: { kind: "Transaction" },
});

export const authInsideNotAllowed = new SurrealNotAllowedError({
    ...server,
    // @ts-expect-error the auth detail inside a not-allowed error is one of the auth kinds
    details: { kind: "Auth", details: { kind: "Forgot" } },
});

export const notFoundTransaction = new SurrealNotFoundError({
    ...server,
    details: { kind: "Transaction" },
});

export const alreadyExistsTransaction = new SurrealAlreadyExistsError({
    ...server,
    // @ts-expect-error a transaction is never said to exist already
    details: { kind: "Transaction" },
});

export const freeConnectionKind = new SurrealServerConnectionError({
    ...server,
    // @ts-expect-error a connection detail is one of the server's kinds
    details: { kind: "Lost" },
});

export const freeAuthKind = new SurrealAuthenticationError({
    // @ts-expect-error why a sign-in was refused is one of the server's kinds
    details: { kind: "WrongPassword" },
    message: "x",
});

export const roleWithoutName = new SurrealAuthenticationError({
    // @ts-expect-error a refused role says which role
    details: { kind: "InvalidRole" },
    message: "x",
});

export const freeConfigurationKind = new SurrealConfigurationError({
    ...server,
    // @ts-expect-error a configuration detail is one of the server's kinds
    details: { kind: "BadConfig" },
});

export const freeSerializationKind = new SurrealSerializationError({
    ...server,
    // @ts-expect-error a serialization detail is one of the server's kinds
    details: { kind: "Encoding" },
});

// Why there is no connection: three reasons, and a failed background start keeps its error.
export const unavailableReasons: Types.Equals<
    UnavailableReason,
    "closed" | "reconnect-exhausted" | "startup-failed"
> = true;
export const startupCause: Types.Equals<
    SurrealConnectionUnavailableError["cause"],
    StartupFailure | undefined
> = true;
export const freeUnavailableReason = new SurrealConnectionUnavailableError({
    // @ts-expect-error a connection is unavailable for one of three reasons
    reason: "busy",
});
export const unavailableAnyCause = new SurrealConnectionUnavailableError({
    reason: "startup-failed",
    // @ts-expect-error the cause of a failed start is the error the layer would have failed with
    cause: new Error("no"),
});

// What a commit that was not acknowledged can have as its cause: each transport failure whose
// delivery the table gives as `outcome-unknown`, and a timeout that was sent, and nothing else.
type OutcomeUnknownTransportTag = {
    readonly [Tag in TransportFailure["_tag"]]: Tag extends keyof typeof delivery
        ? (typeof delivery)[Tag] extends "outcome-unknown"
            ? Tag
            : never
        : never;
}[TransportFailure["_tag"]];
export const outcomeUnknownCauses: Types.Equals<
    Exclude<OutcomeUnknownCause["_tag"], "SurrealTimeoutError">,
    OutcomeUnknownTransportTag
> = true;
export const outcomeUnknownTimeout: Types.Equals<
    Extract<OutcomeUnknownCause, { readonly _tag: "SurrealTimeoutError" }>,
    SurrealTimeoutError<true>
> = true;
export const unreadCommit = new SurrealTransactionOutcomeUnknownError({
    cause: new SurrealProtocolError({ reason: "unreadable-frame", cause: undefined }),
});

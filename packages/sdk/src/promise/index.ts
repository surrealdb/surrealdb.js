/**
 * The `surrealdb/promise` entry: `SurrealClient`, the client of the core as Promises and async
 * iterables, run by one `ManagedRuntime` (decision 14), and the core's errors.
 *
 * It imports the core by the package's name, so each error a Promise rejects with is an instance
 * of the class the core exports: `instanceof` and `_tag` both work, whichever entry the caller
 * imported the class from.
 */

export {
    type CallFailure,
    type Delivery,
    delivery,
    deliveryOf,
    isTransactionConflict,
    LIVE_ACTIONS,
    type LiveAction,
    type LiveEvent,
    type ServerFailure,
    type SessionFailure,
    type SignInFailure,
    type StartupFailure,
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
    SurrealHttpError,
    SurrealLiveClosedError,
    SurrealNotAllowedError,
    SurrealNotFoundError,
    SurrealProtocolError,
    SurrealQueryError,
    SurrealSerializationError,
    SurrealServerConnectionError,
    SurrealServerInternalError,
    SurrealThrownError,
    SurrealTimeoutError,
    SurrealTransactionOutcomeUnknownError,
    SurrealUnsuccessfulApiError,
    SurrealUnsupportedFeatureError,
    SurrealUnsupportedVersionError,
    SurrealUsageError,
    SurrealValidationError,
    type TransactionConflict,
    type TransportFailure,
    timeoutOf,
} from "surrealdb";
export type { PromiseApi, PromiseApiAnswer } from "./api.ts";
export {
    type ClientLayer,
    connect,
    type HttpConnectOptions,
    SurrealClient,
    type WebSocketConnectOptions,
} from "./client.ts";
export type { SurrealIterable } from "./iterate.ts";
export {
    type AnySurrealError,
    type CallOptions,
    type Failures,
    type Fallible,
    isSurrealError,
    type SurrealPromise,
} from "./run.ts";
export type {
    CredentialsProvider,
    Form,
    Gate,
    LiveSubscription,
    MissingCapability,
    MissingService,
    Only,
    Plain,
    PromiseAuth,
    PromiseClient,
    PromiseQueryable,
    PromiseQueryCall,
    PromiseSession,
    PromiseSessionHandle,
    PromiseSessionOptions,
    Within,
    Write,
} from "./types.ts";

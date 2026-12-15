/**
 * The server error's cause chain (2.2.2's `RpcErrorCause` and `ServerErrorOptions.cause`), against
 * the real declarations of `surrealdb`. Nothing here runs.
 *
 * - Every one of the ten kinds may carry a cause, a `ServerErrorCause`, whose own cause is one too.
 * - A cause cannot be written.
 * - `RpcErrorCause` is the wire's shape, as 2.2.2 exported it.
 */
import type { Types } from "effect";
import type {
    OpenDetail,
    RpcErrorCause,
    ServerErrorCause,
    ServerFailure,
    SurrealQueryError,
} from "surrealdb";

type Assert<T extends true> = T;

export type CauseChannels = [
    Assert<Types.Equals<ServerFailure["cause"], ServerErrorCause | undefined>>,
    Assert<Types.Equals<SurrealQueryError["cause"], ServerErrorCause | undefined>>,
    Assert<Types.Equals<ServerErrorCause["cause"], ServerErrorCause | undefined>>,
    Assert<Types.Equals<ServerErrorCause["details"], OpenDetail | undefined>>,
    Assert<Types.Equals<keyof ServerErrorCause, "kind" | "message" | "details" | "cause">>,
    Assert<Types.Equals<RpcErrorCause["cause"], RpcErrorCause | null | undefined>>,
];

export const causeReadOnly = (cause: ServerErrorCause) => {
    // @ts-expect-error a cause the server gave cannot be written
    cause.message = "changed";
};

type Authentication = import("surrealdb").SurrealAuthenticationError;
type Refusal =
    | import("surrealdb").SurrealNotAllowedError
    | import("surrealdb").SurrealNotFoundError;

export type AuthenticationSource = [
    Assert<Types.Equals<Authentication["serverError"], Refusal | undefined>>,
    Assert<Types.Equals<Refusal["kind"], "NotAllowed" | "NotFound">>,
    Assert<Types.Equals<Authentication, import("surrealdb/promise").SurrealAuthenticationError>>,
];

export const refusalReadOnly = (error: Authentication, refusal: Refusal) => {
    // @ts-expect-error the original refusal cannot be replaced
    error.serverError = refusal;
};

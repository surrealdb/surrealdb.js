/**
 * Type tests of the HTTP transport. Nothing here runs.
 */
import type * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import type * as Types from "effect/Types";
import type {
    ServerFailure,
    SurrealCallTerminatedError,
    SurrealEncodeError,
    SurrealHttpError,
    SurrealProtocolError,
    SurrealTimeoutError,
} from "../../../../sdk/src/errors.ts";
import type { HttpSession } from "../../../../sdk/src/internal/http.ts";
import { type HttpConnection, make } from "../../../../sdk/src/transport/Http.ts";

declare const http: HttpConnection;

type Request = ReturnType<HttpConnection["request"]>;

/**
 * A call over HTTP fails with what one exchange can say. No connection is ever unavailable: there
 * is none to lose, so `SurrealConnectionUnavailableError` is not in the union.
 */
export const exactCall: Types.Equals<
    Effect.Error<Request>,
    | SurrealCallTerminatedError
    | SurrealTimeoutError<true>
    | SurrealTimeoutError<false>
    | SurrealEncodeError
    | SurrealProtocolError
    | SurrealHttpError
    | ServerFailure
> = true;

export const callNeedsNothing: Types.Equals<Effect.Services<Request>, never> = true;

// ---- Decision 34: HTTP takes its own address and no reconnect schedule.

// @ts-expect-error the HTTP transport takes an HTTP address
export const webSocketAddress = make("wss://db.example.com/rpc");

// @ts-expect-error HTTP has no connection to lose, so it takes no reconnect schedule
export const reconnect = make("http://127.0.0.1:8000/rpc", { reconnect: Schedule.forever });

// ---- Decision 29: the session's names and token are branded.

// @ts-expect-error a plain string is not a namespace
export const plainNamespace: HttpSession = { namespace: "ns" };

// @ts-expect-error a token is an AccessToken, never a plain string
export const plainToken: HttpSession = { token: "secret" };

// @ts-expect-error a method outside `rpcMethods` cannot be named
export const unknownMethod = http.request({ method: "drop_everything" });

/**
 * Type tests of `Capability.Endpoints`: the server's HTTP endpoints beside `/rpc`. The WebSocket
 * and HTTP layers grant it, an embedded engine does not, a request is always admitted, and the
 * request's channels are exact.
 */

import type {
    Capability,
    HttpTransport,
    SurrealConnectionUnavailableError,
    SurrealEncodeError,
    SurrealEndpointTerminatedError,
    SurrealHttpError,
    SurrealTimeoutError,
    SurrealUsageError,
    Transport,
    WebSocketTransport,
} from "@surrealdb/effect";
import type * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type * as Types from "effect/Types";

declare const endpoints: Capability.EndpointsShape;
type WithHttp = Transport.EndpointFailure | SurrealHttpError;
const asked = endpoints.request({ method: "POST", path: "/import", recheck: () => undefined });

export const exactRequest: {
    readonly success: Types.Equals<Effect.Success<typeof asked>, Transport.EndpointAnswer>;
    readonly error: Types.Equals<
        Effect.Error<typeof asked>,
        | SurrealConnectionUnavailableError
        | SurrealEncodeError
        | SurrealEndpointTerminatedError
        | SurrealTimeoutError<true>
        | SurrealTimeoutError<false>
        | SurrealUsageError
    >;
    readonly services: Types.Equals<Effect.Services<typeof asked>, never>;
} = { success: true, error: true, services: true };

/** Both layers that reach a server over HTTP grant it; an engine is not given it. */
export const granted: {
    readonly webSocket: Types.Equals<
        Extract<Layer.Success<ReturnType<typeof WebSocketTransport.layer>>, Capability.Endpoints>,
        Capability.Endpoints
    >;
    readonly http: Types.Equals<
        Extract<Layer.Success<ReturnType<typeof HttpTransport.layer>>, Capability.Endpoints>,
        Capability.Endpoints
    >;
    readonly engine: Types.Equals<
        Extract<Layer.Success<Transport.EngineTransportLayer>, Capability.Endpoints>,
        never
    >;
} = { webSocket: true, http: true, engine: true };

// @ts-expect-error a request to an endpoint carries its check: it is admitted as a call is
export const unchecked = endpoints.request({ method: "POST", path: "/import" });

// @ts-expect-error the path is beside `/rpc`, from the base: it starts with a slash
export const relative: Transport.EndpointRequest["path"] = "export";

// @ts-expect-error a status is an answer, not a failure: no `SurrealHttpError` comes from it
export const noStatusFailure: Types.Equals<Effect.Error<typeof asked>, WithHttp> = true;

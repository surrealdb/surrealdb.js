/**
 * Type tests of the WebSocket transport's driver. Nothing here runs.
 */
import type * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as Types from "effect/Types";
import type {
    ServerFailure,
    SurrealCallTerminatedError,
    SurrealConnectError,
    SurrealConnectionUnavailableError,
    SurrealEncodeError,
    SurrealProtocolError,
    SurrealTimeoutError,
    SurrealUsageError,
} from "../../../../sdk/src/errors.ts";
import type {
    ReadyFailure,
    RequestFailure,
    TransportShape,
} from "../../../../sdk/src/transport/Transport.ts";
import {
    connect,
    type open,
    type ReconnectSchedule,
    type WebSocketConnection,
    type WebSocketOptions,
} from "../../../../sdk/src/transport/WebSocket.ts";

declare const connection: WebSocketConnection;
declare const transport: TransportShape;
declare const later: Effect.Effect<void>;
declare const usage: SurrealUsageError;

// ---- The exact failures.

type Request = ReturnType<typeof connection.request<never>>;
type Checked = ReturnType<typeof connection.request<SurrealUsageError>>;

/** A call fails with what the machine's outcomes and the wire check can say, and nothing else. */
export const exactCall: Types.Equals<
    Effect.Error<Request>,
    | SurrealConnectionUnavailableError
    | SurrealCallTerminatedError
    | SurrealTimeoutError<true>
    | SurrealTimeoutError<false>
    | SurrealEncodeError
    | SurrealProtocolError
    | ServerFailure
> = true;

/** A call with a check fails with the check's error too, and nothing else more. */
export const exactChecked: Types.Equals<
    Effect.Error<Checked>,
    Effect.Error<Request> | SurrealUsageError
> = true;

// @ts-expect-error a call that carries no check is never withheld, so it cannot fail with a usage error
export const uncheckedUsage: Effect.Error<Request> = usage;

/** The transport's request: the same rule, on the contract every transport implements. */
const plainTransport = transport.request({ method: "ping", params: [] });
export const exactTransportPlain: Types.Equals<
    Effect.Error<typeof plainTransport>,
    RequestFailure
> = true;

export const transportChecked: Effect.Effect<unknown, RequestFailure | SurrealUsageError> =
    transport.request({ method: "ping", params: [], recheck: () => undefined });

// @ts-expect-error a plain call through the contract cannot fail with a usage error
export const transportUncheckedUsage: Effect.Error<typeof plainTransport> = usage;

// @ts-expect-error the check runs in the synchronous section: one that returns an Effect would run after the call was written
export const lateCheck = transport.request({ method: "ping", params: [], recheck: () => later });

/** A call needs nothing: the connection was made in a scope, and the call runs on it. */
export const callNeedsNothing: Types.Equals<Effect.Services<Request>, never> = true;

/** Connecting needs a scope, which owns the connection and every fiber of it. */
export const connectNeedsScope: Types.Equals<
    Effect.Services<ReturnType<typeof connect>>,
    Scope.Scope
> = true;

/** Connecting fails only as decision 23 says: the dial gave up, or the version is refused. */
export const exactConnect: Types.Equals<
    Effect.Error<ReturnType<typeof connect>>,
    ReadyFailure
> = true;

/** Opening cannot fail: it returns at once, and `ready` says how the first connection went. */
export const exactOpen: Types.Equals<Effect.Error<ReturnType<typeof open>>, never> = true;

export const exactReady: Types.Equals<
    Effect.Error<WebSocketConnection["ready"]>,
    ReadyFailure
> = true;

// @ts-expect-error a timeout whose `sent` is not known is no member of the union
export const undecided: Effect.Error<Request> = {} as SurrealTimeoutError<boolean>; // type assertion: the value is never read, only its type

// ---- The status can be read and watched, not written (decision 35).

// @ts-expect-error the status is not a SubscriptionRef, so the caller cannot set it
export const forced = SubscriptionRef.set(connection.status, "connected");

// ---- Only what the client sends can be requested.

// @ts-expect-error a method outside `rpcMethods` cannot be named, so a terminated call can name its own
export const unknownMethod: unknown = connection.request({ method: "drop_everything" });

// @ts-expect-error the WebSocket transport takes a WebSocket address
export const httpAddress = connect("https://db.example.com");

// ---- The heartbeat is given as lengths of time.

export const heartbeatDurations = connect("wss://db.example.com", {
    heartbeat: { interval: "30 seconds", timeout: "10 seconds" },
});

// @ts-expect-error a heartbeat names how long a ping may wait for its answer as well as how often it is sent
export const halfHeartbeat = connect("wss://db.example.com", { heartbeat: { interval: 1000 } });

export const failure: SurrealConnectError | undefined = undefined;

// ---- The reconnect schedule's input (F38).

/** What the supervisor gives the schedule: the last failure, or nothing after a ready socket. */
export const reconnectInput: Types.Equals<
    Schedule.Input<ReconnectSchedule>,
    ReadyFailure | undefined
> = true;

/** A schedule that decides by the failure compiles: it gives up on a version out of range. */
export const decidesByFailure: WebSocketOptions["reconnect"] = Schedule.spaced("1 second").pipe(
    Schedule.while(
        ({ input }: Schedule.Metadata<number, ReadyFailure | undefined>) =>
            input?._tag !== "SurrealUnsupportedVersionError",
    ),
);

/** A schedule that reads no input compiles: its input is `unknown`. */
export const readsNothing: WebSocketOptions["reconnect"] = Schedule.recurs(3);

declare const wantsText: Schedule.Schedule<unknown, string>;
// @ts-expect-error the schedule is given a failure or `undefined`, never text: one that needs text cannot be the reconnect schedule
export const needsText: WebSocketOptions["reconnect"] = wantsText;

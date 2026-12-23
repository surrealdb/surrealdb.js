/**
 * Type tests of the connection as one whole (`withConnection`). Nothing here runs.
 *
 * Each `@ts-expect-error` line is a mistake that must not compile. The rest is
 * `unit/machine/connection.test.ts` and the property in `unit/machine/whole.test.ts`.
 */
import type {
    Abandoned,
    CallError,
    CallId,
    CloseReason,
    Connection,
    ConnectionCommand,
    ConnectionInputIn,
    ConnectionOptions,
    Generation,
    Instant,
    LiveQueryId,
    Request,
    Span,
    Unwritable,
    Write,
} from "@surrealdb/connection";
import { withConnection } from "@surrealdb/connection";
import type { Types } from "effect";

type A = "connection A";
type B = "connection B";

declare const connection: Connection<A>;
declare const options: ConnectionOptions;
declare const id: CallId<A>;
declare const generation: Generation<A>;
declare const otherGeneration: Generation<B>;
declare const write: Write<A>;
declare const otherWrite: Write<B>;
declare const now: Instant;
declare const span: Span;
declare const request: Request;
declare const live: LiveQueryId;
declare const bytes: Uint8Array;

// ---- What is allowed.

export const allowed = {
    opened: connection.step({ kind: "socket-opened", protocol: "cbor", at: now }),
    attempted: connection.step({ kind: "send-attempted", write, threw: false, at: now }),
    frame: connection.step({ kind: "frame", generation, data: bytes, at: now }),
    tick: connection.step({ kind: "tick", at: now }),
    alive: connection.step({ kind: "alive", generation, at: now }),
    streamed: connection.register("user", request, {
        stream: { requested: true, inTransaction: false, configured: true },
    }),
    pulled: connection.pull(generation, live),
    phase: withConnection(options, (inside) => inside.state.phase),
};

// ---- A connection and its values stay inside `withConnection` (decision 31).

// @ts-expect-error the connection cannot be the callback's answer: its owner has no name outside
export const escapedConnection = withConnection(options, (inside) => inside);

// @ts-expect-error nor can a write it made
export const escapedWrite = withConnection(options, (inside) => inside.next());

// ---- A write comes only from `next()`, and belongs to one connection (decision 18).

// @ts-expect-error a write cannot be made up: its witness is private
export const forgedWrite: Write<A> = { kind: "write", id, generation, bytes, streamed: false };

// @ts-expect-error a write copied with another call's id is not a write
export const retargetedWrite: Write<A> = { ...write, id };

export const foreignWrite = connection.step({
    kind: "send-attempted",
    // @ts-expect-error a write of one connection cannot report a send on another
    write: otherWrite,
    threw: false,
    at: now,
});

// @ts-expect-error an attempt says when it was made, for the heartbeat
export const untimedAttempt = connection.step({ kind: "send-attempted", write, threw: false });

export const ticketAsWrite = connection.step({
    kind: "send-attempted",
    // @ts-expect-error an attempt reports a write, not the ticket inside it
    ticket: write,
    threw: false,
    at: now,
});

// @ts-expect-error a frame names the socket it came from
export const unnamedFrame = connection.step({ kind: "frame", data: bytes, at: now });

export const foreignFrame = connection.step({
    kind: "frame",
    // @ts-expect-error a frame of one connection's socket is not another's
    generation: otherGeneration,
    data: bytes,
    at: now,
});

// ---- Time is an instant, never a plain number or a length of time.

// @ts-expect-error a tick is at an instant, not at a number
export const tickAtNumber = connection.step({ kind: "tick", at: 30_000 });

// @ts-expect-error a length of time is not a point in time
export const tickAtSpan = connection.step({ kind: "tick", at: span });

// @ts-expect-error a socket opens at an instant, on a subprotocol it names
export const openedUntimed = connection.step({ kind: "socket-opened", protocol: "cbor" });

// ---- The machine's own calls are its own.

// @ts-expect-error a caller does not bind a call to a socket: pings and cancels are the machine's
export const boundByCaller = connection.register("socket", request, generation);

// @ts-expect-error a user call may be streamed, by a choice, not by a flag
export const streamFlag = connection.register("user", request, { stream: true });

export const plainPolicy = connection.step({
    kind: "live-subscribe",
    generation,
    id: live,
    // @ts-expect-error a reader's bound is a policy that `bufferPolicy` made, not a number
    policy: 16,
});

// ---- Each input belongs to its phases (decision 16).

export const frameWithoutSocket: ConnectionInputIn<"connecting", A> = {
    // @ts-expect-error nothing is read before a socket opens
    kind: "frame",
    generation,
    data: bytes,
    at: now,
};

// @ts-expect-error nor does the clock matter without a socket
export const tickWithoutSocket: ConnectionInputIn<"connecting", A> = { kind: "tick", at: now };

// @ts-expect-error a closed connection accepts nothing
export const afterClose: ConnectionInputIn<"closed", A> = { kind: "tick", at: now };

// ---- What the driver is told.

type SettleOf = Extract<ConnectionCommand<A>, { readonly kind: "settle" }>;

export const told: {
    readonly errorsAreRead: Types.Equals<
        Extract<SettleOf["outcome"], { readonly kind: "server-error" }>["error"],
        CallError
    >;
    readonly fourCloseReasons: Types.Equals<
        Extract<ConnectionCommand<A>, { readonly kind: "close-socket" }>["reason"],
        CloseReason
    >;
    readonly closeReasons: Types.Equals<
        CloseReason,
        "shutdown" | "send-failed" | "pong-timeout" | "ping-failed"
    >;
    readonly noPingCommand: Types.Equals<
        Extract<ConnectionCommand<A>, { readonly kind: "ping" }>,
        never
    >;
    readonly noCancelCommand: Types.Equals<
        Extract<ConnectionCommand<A>, { readonly kind: "cancel" }>,
        never
    >;
    readonly noWriteCommand: Types.Equals<
        Extract<ConnectionCommand<A>, { readonly kind: "write" }>,
        never
    >;
    readonly wakeAtAnInstant: Types.Equals<
        Extract<ConnectionCommand<A>, { readonly kind: "wake-at" }>["at"],
        Instant
    >;
    readonly nextIsOneWrite: Types.Equals<
        ReturnType<Connection<A>["next"]>,
        Write<A> | Unwritable<A> | Abandoned<A> | undefined
    >;
    readonly unwritableIsUnsent: Types.Equals<Unwritable<A>["sent"], false>;
    readonly abandonedWasSent: Types.Equals<Abandoned<A>["sent"], true>;
} = {
    errorsAreRead: true,
    fourCloseReasons: true,
    closeReasons: true,
    noPingCommand: true,
    noCancelCommand: true,
    noWriteCommand: true,
    wakeAtAnInstant: true,
    nextIsOneWrite: true,
    unwritableIsUnsent: true,
    abandonedWasSent: true,
};

declare const settle: SettleOf;
// @ts-expect-error what an outcome says about delivery cannot be written
settle.outcome.sent = false;

// @ts-expect-error a write's socket cannot be changed
write.generation = generation;

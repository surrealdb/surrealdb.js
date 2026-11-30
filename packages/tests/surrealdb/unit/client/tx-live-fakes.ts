/**
 * A scripted transport and capabilities, for the tests of transactions and live queries. Each
 * call is recorded before it is answered, so a test can say what was sent and what was not.
 */
import { CborCodec } from "@surrealdb/sqon";
import { Cause, Effect, Exit, type Layer, Logger, Option, Stream } from "effect";
import type { LiveQueryId, SessionId, TransactionId } from "../../../../sdk/src/Brand.ts";
import type * as Capability from "../../../../sdk/src/Capability.ts";
import type {
    ServerFeature,
    SurrealLiveClosedError,
    SurrealUnsupportedFeatureError,
} from "../../../../sdk/src/errors.ts";
import {
    type Call,
    type ConnectionId,
    type ConnectionStatus,
    connection,
    type LiveBuffer,
    type LiveNotification,
    type RequestFailure,
    type Subscribable,
    type TransportShape,
} from "../../../../sdk/src/transport/Transport.ts";

/** The codec a fake transport copies a value through, as the real ones do. */
const wire = new CborCodec({});

/** What the server answers one call with. */
export type Answer = (call: Call) => Effect.Effect<unknown, RequestFailure>;

export interface ScriptedTransport {
    readonly shape: TransportShape;
    /** Every call, in the order it was sent. */
    readonly calls: Array<Call>;
}

/**
 * A transport that answers each call with `answer`, and supports what `features` lists. Its
 * status is `connected` unless the test gives another.
 */
export const scriptedTransport = (
    answer: Answer,
    features: ReadonlyArray<ServerFeature> = ["transactions", "sessions", "query-streaming"],
    status: Subscribable<ConnectionStatus> = {
        current: Effect.succeed("connected"),
        changes: Stream.empty,
    },
): ScriptedTransport => {
    const calls: Array<Call> = [];
    const shape: TransportShape = {
        copy: (value) => wire.decode<unknown>(wire.encode(value)),
        connection: connection(),
        request: (call) =>
            Effect.suspend(() => {
                calls.push(call);
                return answer(call);
            }),
        supports: (feature) => features.includes(feature),
        // These tests read nothing of a session's state.
        session: () => ({ current: Effect.succeed(undefined), changes: Stream.make(undefined) }),
        status,
    };
    return { shape, calls };
};

/** An entry of a `query` answer for a statement that ran. */
export const ok = (result: unknown) => ({ status: "OK", result, time: "1µs" });

/** An entry of a `query` answer for a statement that failed, as a 3.x server sends it. */
export const failed = (kind: string, detail: string | undefined, message = "failed") => ({
    status: "ERR",
    result: message,
    time: "1µs",
    kind,
    ...(detail === undefined ? {} : { details: { kind: detail } }),
});

/** A sealed id, as a transport makes one from the server's answer. */
export const sealedTransaction = (text: string): TransactionId => text as unknown as TransactionId; // type assertion: a test stands in for the transport, which alone makes a sealed id

export const sealedSession = (text: string): SessionId => text as unknown as SessionId; // type assertion: a test stands in for the transport, which alone makes a sealed id

/** What the scripted interactive transactions were asked to do, in order. */
export type TransactionStep =
    | { readonly kind: "begin"; readonly session: SessionId | undefined }
    | { readonly kind: "commit" | "cancel"; readonly transaction: TransactionId };

export interface ScriptedTransactions {
    readonly shape: Capability.TransactionsShape;
    readonly steps: Array<TransactionStep>;
}

export interface TransactionScript {
    readonly begin?: () => Effect.Effect<
        TransactionId,
        RequestFailure | SurrealUnsupportedFeatureError
    >;
    readonly commit?: (transaction: TransactionId) => Effect.Effect<void, RequestFailure>;
    readonly cancel?: (transaction: TransactionId) => Effect.Effect<void, RequestFailure>;
}

/** A transactions capability of `owner`'s connection whose calls follow `script`. */
export const scriptedTransactions = (
    owner: ConnectionId,
    script: TransactionScript = {},
): ScriptedTransactions => {
    const steps: Array<TransactionStep> = [];
    let begun = 0;
    const shape: Capability.TransactionsShape = {
        capability: "transactions",
        connection: owner,
        begin: (session) =>
            Effect.suspend(() => {
                steps.push({ kind: "begin", session });
                begun += 1;
                return script.begin?.() ?? Effect.succeed(sealedTransaction(`tx-${begun}`));
            }),
        commit: (transaction) =>
            Effect.suspend(() => {
                steps.push({ kind: "commit", transaction });
                return script.commit?.(transaction) ?? Effect.void;
            }),
        cancel: (transaction) =>
            Effect.suspend(() => {
                steps.push({ kind: "cancel", transaction });
                return script.cancel?.(transaction) ?? Effect.void;
            }),
    };
    return { shape, steps };
};

/** A streaming capability of `owner`'s connection, whose every stream gives `rows`. */
export const scriptedStreaming = (
    owner: ConnectionId,
    rows: ReadonlyArray<unknown>,
): { readonly shape: Capability.StreamingShape; readonly calls: Array<Call> } => {
    const calls: Array<Call> = [];
    const shape: Capability.StreamingShape = {
        capability: "streaming",
        connection: owner,
        stream: (call) =>
            Stream.suspend(() => {
                calls.push(call);
                return Stream.make({ kind: "rows", statement: 0, batch: 0, rows });
            }),
    };
    return { shape, calls };
};

/** A live capability of `owner`'s connection, whose streams `notifications` gives. */
export const scriptedLive = (
    owner: ConnectionId,
    notifications: (id: LiveQueryId) => Stream.Stream<LiveNotification, SurrealLiveClosedError>,
): {
    readonly shape: Capability.LiveShape;
    readonly subscribed: Array<LiveQueryId>;
    readonly buffers: Array<LiveBuffer | undefined>;
} => {
    const subscribed: Array<LiveQueryId> = [];
    const buffers: Array<LiveBuffer | undefined> = [];
    const shape: Capability.LiveShape = {
        capability: "live",
        connection: owner,
        notifications: (id, buffer) =>
            Stream.suspend(() => {
                subscribed.push(id);
                buffers.push(buffer);
                return notifications(id);
            }),
    };
    return { shape, subscribed, buffers };
};

/** One line a logger was given. */
export interface LogLine {
    readonly level: string;
    readonly message: unknown;
    readonly cause: string;
}

/** A logger that keeps every line, in place of the default one. */
export const capturedLogs = (): {
    readonly layer: Layer.Layer<never>;
    readonly lines: Array<LogLine>;
} => {
    const lines: Array<LogLine> = [];
    const logger = Logger.make((options) => {
        lines.push({
            level: options.logLevel,
            message: options.message,
            cause: Cause.pretty(options.cause),
        });
    });
    return { layer: Logger.layer([logger]), lines };
};

/**
 * The typed failure of an exit, or `undefined`. A failure carries the span of the operation it
 * came from in its cause, so tests compare the error, not the whole exit.
 */
export const failureOf = <A, E>(exit: Exit.Exit<A, E>): E | undefined =>
    Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined;

/** The value of an exit that succeeded, or `undefined`. */
export const successOf = <A, E>(exit: Exit.Exit<A, E>): A | undefined =>
    Exit.isSuccess(exit) ? exit.value : undefined;

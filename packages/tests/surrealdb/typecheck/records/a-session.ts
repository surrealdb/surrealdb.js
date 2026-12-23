/**
 * Type tests of the rows of `v3/PARITY.md` for the client's classes, its configuration, what a
 * call takes, the trace types and the server's features: each 2.2.2 name's 3.0 form imported from
 * `surrealdb` and used. Nothing runs.
 */

import {
    BoundQuery,
    type Capability,
    type Connection,
    type Database,
    type HttpConfig,
    type Namespace,
    type Queryable,
    RecordId,
    type ServerFeature,
    type Session,
    type SessionId,
    type StartupFailure,
    Surreal,
    type SurrealConfig,
    serverFeatures,
    type TRACE_KINDS,
    type TraceKind,
    type TraceLink,
    type TraceReference,
    type TraceRelation,
    type Transaction,
    type TransactionConflict,
    type TransactionHandle,
    type TransactionOptions,
    type WebSocketConfig,
    type WebSocketOptions,
} from "@surrealdb/effect";
import type { Types } from "effect";
import type * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as StandardSchema from "effect/StandardSchema";
import type * as Stream from "effect/Stream";

declare const db: Connection;
declare const session: Session;
declare const dial: NonNullable<WebSocketOptions["dial"]>;
const a = new RecordId("person", "a");

// ---- The client's classes

/** A session and a transaction's handle share one shape: `Queryable<R>`. */
export const surrealQueryable: {
    readonly session: Types.Equals<Session["query"], Queryable<never>["query"]>;
    readonly handle: Types.Equals<
        TransactionHandle<"r">["query"],
        Queryable<Transaction<"r">>["query"]
    >;
} = { session: true, handle: true };

export const surrealSession: Session = db;

export const surrealLayers: {
    readonly layer: Layer.Layer<Surreal, StartupFailure, unknown>;
    readonly webSocket: Layer.Layer<Surreal, StartupFailure>;
    readonly http: Layer.Layer<Surreal, StartupFailure>;
} = {
    layer: Surreal.layer(),
    webSocket: Surreal.layerWebSocket("ws://127.0.0.1:8000/rpc"),
    http: Surreal.layerHttp("http://127.0.0.1:8000"),
};

/** The body of `withTransaction` is given a `TransactionHandle` of its own region. */
export const surrealTransaction: unknown = db.withTransaction((tx) => {
    // @ts-expect-error the body is given a transaction's handle, which begins no other
    void tx.withTransaction;
    return tx.query("RETURN 1");
});

// ---- A decoder may be a Standard Schema

const text: StandardSchema.StandardSchemaV1<unknown, string> = {
    "~standard": {
        version: 1,
        vendor: "records",
        validate: (value) =>
            typeof value === "string" ? { value } : { issues: [{ message: "not text" }] },
    },
};
export const standardSchemaV1: Types.Equals<
    Effect.Success<ReturnType<typeof decodedQuery>>,
    string
> = true;
const decodedQuery = () => session.query("RETURN 'a'", { decoder: text });

// ---- A session's id is sealed

export const sessionId: SessionId | undefined = session.id;
// @ts-expect-error a session's id is made only by a transport: text is not one
export const madeSessionId: SessionId = "0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f70";

// ---- The configuration

/** Each transport's own options, and no option the other has. */
export const driverOptions: {
    readonly webSocket: WebSocketConfig;
    readonly http: HttpConfig;
} = { webSocket: { transport: {} }, http: { transport: {} } };
// @ts-expect-error HTTP has no reconnect: it holds no socket
export const httpReconnect: HttpConfig = { reconnect: Schedule.recurs(3) };

// @ts-expect-error a socket is dialled by the WebSocket transport only
export const httpDial: HttpConfig = { transport: { dial } };

/** A call written to a socket that dropped is written again only when asked (decision 17). */
export const resending: WebSocketConfig = { transport: { resendPending: true } };
// @ts-expect-error HTTP holds no socket, so it has nothing to write again
export const httpResending: HttpConfig = { transport: { resendPending: true } };

export const connectOptions: ReadonlyArray<SurrealConfig> = [{}, { reconnect: Schedule.recurs(3) }];

/** `reconnect` is a `Schedule`. */
export const reconnectOptions: WebSocketConfig = {
    reconnect: Schedule.exponential("1 second"),
};
// @ts-expect-error a reconnect is a `Schedule`, not 2.2.2's object of numbers
export const reconnectObject: WebSocketConfig = { reconnect: { attempts: 5 } };

export const transactionOptions: TransactionOptions = { retryConflicts: Schedule.recurs(3) };
export const retryInput: Types.Equals<
    Schedule.Input<NonNullable<TransactionOptions["retryConflicts"]>>,
    TransactionConflict
> = true;

// ---- What a call takes

export const queryLike: ReadonlyArray<unknown> = [
    session.query("RETURN 1"),
    session.query(new BoundQuery("RETURN $a", { a: 1 })),
];
// @ts-expect-error a query is text or a `BoundQuery`, not an object of its parts
export const queryObject = session.query({ query: "RETURN 1", bindings: {} });

export const namespaceDatabase: {
    readonly use: Types.Equals<
        Parameters<Session["use"]>[0],
        { readonly namespace?: Namespace; readonly database?: Database }
    >;
    readonly namespace: Types.Equals<Effect.Success<Session["namespace"]>, Namespace | undefined>;
    readonly database: Types.Equals<Effect.Success<Session["database"]>, Database | undefined>;
} = { use: true, namespace: true, database: true };

/** `queryRows` gives one row at a time, decoded when the call has a decoder. */
export const streamedRow: Types.Equals<
    Stream.Success<ReturnType<typeof decodedRows>>,
    string
> = true;
/** A stream of rows needs a transport that streams. */
export const rowsNeedStreaming: Types.Equals<
    Stream.Services<ReturnType<typeof undecodedRows>>,
    Capability.Streaming
> = true;
const decodedRows = () => session.queryRows("SELECT * FROM a", { decoder: text });
export const undecodedRow: Types.Equals<
    Stream.Success<ReturnType<typeof undecodedRows>>,
    unknown
> = true;
const undecodedRows = () => session.queryRows("SELECT * FROM a");

// ---- The trace

export const traceKinds: Types.Equals<
    (typeof TRACE_KINDS)[number],
    "relations" | "references" | "links" | "variables" | "subscriptions"
> = true;
export const traceKind: Types.Equals<TraceKind, (typeof TRACE_KINDS)[number]> = true;
/** An end the session cannot read is absent. */
export const traceRelation: ReadonlyArray<TraceRelation> = [
    { in: a, edge: a, out: a },
    { edge: a },
];
export const traceReference: TraceReference = { referrer: a, referenced: a };
export const traceLink: TraceLink = { record: a, field: "friend", target: a };

// ---- The server's features

export const features: {
    readonly names: Types.Equals<(typeof serverFeatures)[number], ServerFeature>;
    readonly supports: Types.Equals<Connection["supports"], (feature: ServerFeature) => boolean>;
} = { names: true, supports: true };
export const nine: 9 = serverFeatures.length;
// @ts-expect-error a feature without a version gate is not one: live queries are a capability
export const liveQueries = db.supports("live-queries");

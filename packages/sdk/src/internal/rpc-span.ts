/**
 * The span of each RPC call a transport carries: the 3.0 form of 2.2.2's `applyDiagnostics`
 * (`engine/diagnostics.ts`), which wrapped an engine to report every call it made. Any `Tracer`
 * the program provides sees one span per call, from the moment it is made until its answer, a
 * wait for a connection included, and its exit says how it ended. What a connection goes through
 * is its `status`, to read and to watch.
 *
 * A span carries names only, as the client's own do (`telemetry.ts`): the method, the protocol
 * and the system. Never a parameter, a binding, a token or an answer: a span is read by whoever
 * runs the tracing backend, which is not the database's access control. The attribute names
 * follow OpenTelemetry's conventions for RPC clients.
 */
import * as Effect from "effect/Effect";
import type { RpcMethod } from "../errors.ts";

/** The protocol a transport speaks. */
export type RpcProtocol = "websocket" | "http";

/** The name of the span of one call: one per method, so a name cannot be misspelt. */
export type RpcSpanName<Method extends RpcMethod = RpcMethod> = `surrealdb.rpc.${Method}`;

/** What the span of one call says: names, never values. */
export type RpcSpanAttributes = {
    readonly "db.system.name": "surrealdb";
    readonly "rpc.system": "surrealdb";
    readonly "rpc.method": RpcMethod;
    readonly "network.protocol.name": RpcProtocol;
};

export const rpcSpanName = <Method extends RpcMethod>(method: Method): RpcSpanName<Method> =>
    `surrealdb.rpc.${method}`;

/** The attributes of the span of one call. */
export const rpcSpanAttributes = (protocol: RpcProtocol, method: RpcMethod): RpcSpanAttributes => ({
    "db.system.name": "surrealdb",
    "rpc.system": "surrealdb",
    "rpc.method": method,
    "network.protocol.name": protocol,
});

/** Runs one call in its span, a client span. */
export const traced = <A, E, R>(
    protocol: RpcProtocol,
    method: RpcMethod,
    call: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
    Effect.withSpan(call, rpcSpanName(method), {
        kind: "client",
        attributes: rpcSpanAttributes(protocol, method),
    });

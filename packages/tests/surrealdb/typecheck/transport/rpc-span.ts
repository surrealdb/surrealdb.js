/**
 * Type tests of the span of each RPC call (`internal/rpc-span.ts`). Nothing here runs.
 */
import type * as Types from "effect/Types";
import {
    type RpcSpanAttributes,
    type RpcSpanName,
    rpcSpanAttributes,
    rpcSpanName,
} from "../../../../sdk/src/internal/rpc-span.ts";

/** A span is named from the list of methods, and its name says which. */
export const named: Types.Equals<
    ReturnType<typeof rpcSpanName<"query">>,
    "surrealdb.rpc.query"
> = true;

export const anyName: RpcSpanName = rpcSpanName("signin");

// @ts-expect-error a method outside `rpcMethods` has no span: its name cannot be misspelt
export const misspelt = rpcSpanName("qeury");

export const withText: RpcSpanAttributes = {
    ...rpcSpanAttributes("http", "query"),
    // @ts-expect-error a span carries names only: the text of a query is not one of its attributes
    "db.query.text": "",
};

// @ts-expect-error a transport speaks WebSocket or HTTP, and a span says which
export const otherProtocol = rpcSpanAttributes("grpc", "query");

/**
 * Capabilities: what a transport can do, as services.
 *
 * An operation that needs a capability has it in its requirements. The layer of a transport
 * provides the capabilities that transport has. So a live query over HTTP does not compile, and
 * no run-time check or test is needed for it.
 *
 * Each capability's value is the transport's own implementation, whose operations are declared in
 * `transport/Transport.ts`, and it holds the `ConnectionId` of the transport that granted it. A
 * transport provides one with `Layer.succeed(Capability.Live, value)`.
 */
import * as Context from "effect/Context";
import {
    type CapabilityName,
    capabilityNames,
    type EndpointsShape,
    type Granted,
    type LiveShape,
    type SessionsShape,
    type StreamingShape,
    type TransactionsShape,
    type TransferShape,
} from "./transport/Transport.ts";

/** The one list of capability names. */
export const names = capabilityNames;
export type Name = CapabilityName;
export type {
    EndpointsShape,
    Granted,
    LiveShape,
    SessionsShape,
    StreamingShape,
    TransactionsShape,
    TransferShape,
};

/** Live queries: `live` and `liveOf`. */
export class Live extends Context.Service<Live, LiveShape>()("surrealdb/Capability/Live") {}

/** More than one session on a connection: `newSession`. */
export class Sessions extends Context.Service<Sessions, SessionsShape>()(
    "surrealdb/Capability/Sessions",
) {}

/** Interactive transactions: `withTransaction`. */
export class Transactions extends Context.Service<Transactions, TransactionsShape>()(
    "surrealdb/Capability/Transactions",
) {}

/** Rows delivered while the query still runs: `queryRows`. */
export class Streaming extends Context.Service<Streaming, StreamingShape>()(
    "surrealdb/Capability/Streaming",
) {}

/**
 * The server's HTTP endpoints beside `/rpc`, with the session's namespace, database and token:
 * `exportModel` and the custom API's endpoint. The WebSocket and HTTP transports grant it.
 */
export class Endpoints extends Context.Service<Endpoints, EndpointsShape>()(
    "surrealdb/Capability/Endpoints",
) {}

/** An import and an export of SurrealQL: `import`, `export` and `exportStream`. */
export class Transfer extends Context.Service<Transfer, TransferShape>()(
    "surrealdb/Capability/Transfer",
) {}

/** Every capability. A transport that can do everything provides this. */
export type All = Live | Sessions | Transactions | Streaming | Endpoints | Transfer;

/**
 * The service of each capability, by name. The `satisfies` clause rejects this table unless it
 * has an entry for every name, each granting the capability it is filed under.
 */
export const byName = {
    live: Live,
    sessions: Sessions,
    transactions: Transactions,
    streaming: Streaming,
    endpoints: Endpoints,
    transfer: Transfer,
} as const satisfies { readonly [Granting in Name]: Context.Key<unknown, Granted<Granting>> };

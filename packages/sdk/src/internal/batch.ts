/** Internal batch checks. Symbol properties survive the client's timeout spreads.
 * Only the transport's RPC fields reach the wire. No version RPC is needed.
 */
import type { SurrealEncodeError } from "../errors.ts";
import type { Call, TransportShape } from "../transport/Transport.ts";

export const batchVersion: unique symbol = Symbol("batchVersion");
export const batchCheck: unique symbol = Symbol("batchCheck");

export interface BatchTransport extends TransportShape {
    readonly [batchVersion]?: () => string | undefined;
}

export interface BatchCall extends Call {
    readonly [batchCheck]?: () => SurrealEncodeError | undefined;
}

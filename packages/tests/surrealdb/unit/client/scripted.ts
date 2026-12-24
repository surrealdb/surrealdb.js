/**
 * A transport whose answers a test writes: it records every call it is given and answers each
 * with what `answer` returns for it. No socket, no server.
 */
import { CborCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { RequestFailure } from "../../../../sdk/src/transport/Transport.ts";
import {
    type Call,
    type ConnectionId,
    connection,
    sessionLedger,
    type TransportShape,
} from "../../../../sdk/src/transport/Transport.ts";

/** The codec a fake transport copies a value through, as the real ones do. */
const wire = new CborCodec({});

export interface Scripted {
    readonly transport: TransportShape;
    readonly calls: ReadonlyArray<Call>;
}

/** One statement's result, as a query's answer holds it. */
export const ok = (result: unknown) => ({ status: "OK", time: "1ms", result });

export const scripted = (
    answer: (call: Call) => Effect.Effect<unknown, RequestFailure> = () =>
        Effect.succeed([ok(null)]),
    id: ConnectionId = connection(),
): Scripted => {
    const calls: Array<Call> = [];
    const copy = (value: unknown) => wire.decode<unknown>(wire.encode(value));
    // What the session is, kept from the calls it carried, as every transport keeps it (N03).
    const sessions = Effect.runSync(sessionLedger(copy));
    const transport: TransportShape = {
        copy,
        connection: id,
        request: (call) =>
            sessions.observe(
                call,
                Effect.suspend(() => {
                    calls.push(call);
                    return answer(call);
                }),
            ),
        session: sessions.session,
        credentials: sessions.credentials,
        supports: () => true,
        status: { current: Effect.succeed("connected"), changes: Stream.make("connected") },
    };
    return { transport, calls };
};

/**
 * The codec tests share the integration harness server and use a private namespace per file.
 * The client runs over WebSocket and HTTP with the codecs each case supplies.
 */
import { beforeAll } from "bun:test";
import { Auth, Database, Namespace, Surreal, type SurrealError } from "@surrealdb/effect";
import type { CborCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { runId, type Server, server, stopAfterFile } from "../harness-host.ts";

export const transports = ["ws", "http"] as const;
export type TransportName = (typeof transports)[number];

/** What a case gives the transport: its own codecs, or the transport's own. */
export interface Codecs {
    readonly cbor: CborCodec;
    readonly cbor2?: CborCodec;
}

const auth = Auth.provider(Effect.succeed({ username: "root", password: Redacted.make("root") }));

/**
 * Defines `databases` databases for this file and gives the client of a database by its number, from 1.
 */
export const codecServer = (databases: number) => {
    stopAfterFile();
    const namespace = Namespace(`codec_${runId}`);
    let endpoint: Server;

    beforeAll(async () => {
        endpoint = await server();
        // Each case has a database of its own, defined here: a server of 3.x does not make one.
        const defined = Array.from(
            { length: databases },
            (_, index) => `DEFINE DATABASE IF NOT EXISTS db${index + 1};`,
        ).join(" ");
        const response = await fetch(new URL("/sql", endpoint.http), {
            method: "POST",
            headers: { Authorization: `Basic ${btoa("root:root")}`, Accept: "application/json" },
            body: `DEFINE NAMESPACE IF NOT EXISTS ${namespace}; USE NS ${namespace}; ${defined}`,
        });
        if (!response.ok) throw new Error("the server did not start");
    }, 20_000);

    /** The client of database `index` over `transport`, with `codecs` when a case gives them. */
    const client = (
        transport: TransportName,
        index: number,
        codecs?: Codecs,
    ): Layer.Layer<Surreal, unknown> => {
        const options = {
            namespace,
            database: Database(`db${index}`),
            auth,
            ...(codecs === undefined ? {} : { transport: { codecs } }),
        };
        return transport === "ws"
            ? Surreal.layerWebSocket(endpoint.ws, options)
            : Surreal.layerHttp(endpoint.http, options);
    };

    return { client };
};

/** Runs `program` on the client `layer` gives, closed after it. */
export const over = <A>(
    layer: Layer.Layer<Surreal, unknown>,
    program: Effect.Effect<A, SurrealError, Surreal>,
): Promise<A> => Effect.runPromise(Effect.scoped(Effect.provide(program, layer)));

/** What `program` ended with, on the client `layer` gives. */
export const exitOver = <A>(
    layer: Layer.Layer<Surreal, unknown>,
    program: Effect.Effect<A, SurrealError, Surreal>,
) => Effect.runPromise(Effect.exit(Effect.scoped(Effect.provide(program, layer))));

/**
 * The server of the codec tests: the one under test, started in memory on a free port before a
 * file's tests and stopped after, with the databases they use defined. And the client over
 * WebSocket and over HTTP, signed in as root, with the codecs a case gives.
 */
import { afterAll, beforeAll } from "bun:test";
import type { CborCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import getPort from "get-port";
import { Auth, Database, Namespace, Surreal, type SurrealError } from "surrealdb";

export const transports = ["ws", "http"] as const;
export type TransportName = (typeof transports)[number];

/** What a case gives the transport: its own codecs, or the transport's own. */
export interface Codecs {
    readonly cbor: CborCodec;
    readonly cbor2?: CborCodec;
}

const auth = Auth.provider(Effect.succeed({ username: "root", password: Redacted.make("root") }));

/**
 * Starts the server for the file that calls it, with `databases` databases in the namespace
 * `codec`, and gives the client of a database by its number, from 1.
 */
export const codecServer = (databases: number) => {
    let server: ReturnType<typeof Bun.spawn> | undefined;
    let port = 0;

    beforeAll(async () => {
        port = await getPort();
        server = Bun.spawn(
            [
                // The server under test: the one `server-version.ts` reads, so a gate and the run agree.
                process.env.SURREAL_EXECUTABLE_PATH ?? "surreal",
                "start",
                "--user",
                "root",
                "--pass",
                "root",
                "--bind",
                `127.0.0.1:${port}`,
                "memory",
            ],
            { stdout: "ignore", stderr: "ignore" },
        );
        for (let attempt = 0; attempt < 100; attempt++) {
            const healthy = await fetch(`http://127.0.0.1:${port}/health`).then(
                (response) => response.ok,
                () => false,
            );
            if (healthy) break;
            await Bun.sleep(100);
        }
        // Each case has a database of its own, defined here: a server of 3.x does not make one.
        const defined = Array.from(
            { length: databases },
            (_, index) => `DEFINE DATABASE IF NOT EXISTS db${index + 1};`,
        ).join(" ");
        const response = await fetch(`http://127.0.0.1:${port}/sql`, {
            method: "POST",
            headers: { Authorization: `Basic ${btoa("root:root")}`, Accept: "application/json" },
            body: `DEFINE NAMESPACE IF NOT EXISTS codec; USE NS codec; ${defined}`,
        });
        if (!response.ok) throw new Error("the server did not start");
    }, 20_000);

    afterAll(() => {
        server?.kill();
    });

    /** The client of database `index` over `transport`, with `codecs` when a case gives them. */
    const client = (
        transport: TransportName,
        index: number,
        codecs?: Codecs,
    ): Layer.Layer<Surreal, unknown> => {
        const options = {
            namespace: Namespace("codec"),
            database: Database(`db${index}`),
            auth,
            ...(codecs === undefined ? {} : { transport: { codecs } }),
        };
        return transport === "ws"
            ? Surreal.layerWebSocket(`ws://127.0.0.1:${port}/rpc`, options)
            : Surreal.layerHttp(`http://127.0.0.1:${port}/rpc`, options);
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

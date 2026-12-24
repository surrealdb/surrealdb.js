import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import type * as Capability from "../../../../sdk/src/Capability.ts";
import { Auth, Database, Namespace, Surreal } from "../../../../sdk/src/index.ts";
import type { StreamChunk } from "../../../../sdk/src/transport/Transport.ts";

const RECORDS = 120;
export const root = { username: "root", password: Redacted.make("root") } as const;

let database = 0;

/** Runs `body` on a client of a fresh database of `server`, seeded with the records. */
const seeded = <A, E>(
    server: { readonly port: number },
    body: (
        db: Surreal["Service"],
    ) => Effect.Effect<A, E, Capability.Streaming | Capability.Transactions>,
) => {
    database += 1;
    const name = `intent${database}`;
    return Effect.runPromiseExit(
        Effect.scoped(
            Effect.provide(
                Effect.flatMap(Effect.service(Surreal), (db) =>
                    Effect.andThen(
                        db.query(
                            `DEFINE NAMESPACE IF NOT EXISTS intent; USE NS intent; DEFINE DATABASE IF NOT EXISTS ${name}; USE DB ${name}; FOR $n IN 1..=${RECORDS} { CREATE wide SET n = $n }`,
                        ),
                        body(db),
                    ),
                ),
                Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {
                    namespace: Namespace("intent"),
                    database: Database(name),
                    auth: Auth.provider(Effect.succeed(root)),
                }),
            ),
        ),
    );
};

/** How many rows a stream gave, and in how many chunks of rows. */
const read = <E, R>(chunks: Stream.Stream<StreamChunk, E, R>) =>
    Effect.map(Stream.runCollect(chunks), (all) => {
        let rows = 0;
        let batches = 0;
        for (const chunk of all) {
            if (chunk.kind === "rows") {
                rows += chunk.rows.length;
                batches += 1;
            } else if (chunk.kind === "single" && Array.isArray(chunk.value)) {
                rows += chunk.value.length;
            }
        }
        return { rows, batches };
    });

const value = <A, E>(exit: Exit.Exit<A, E>): A => {
    if (Exit.isSuccess(exit)) return exit.value;
    throw new Error(`the program failed: ${String(exit.cause)}`);
};

export { RECORDS, read, seeded, value };

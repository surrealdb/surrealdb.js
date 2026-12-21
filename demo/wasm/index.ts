import * as surrealdb from "@surrealdb/effect";
import { Database, Namespace, Surreal } from "@surrealdb/effect";
import { WasmEngine } from "@surrealdb/wasm";
import WorkerAgent from "@surrealdb/wasm/worker?worker";
import { Effect, Layer } from "effect";

// The client over the embedded engine, in a Web Worker, in memory. Vite builds the worker script
// from the package's `./worker` entry.
const Live = Surreal.layer({ namespace: Namespace("test"), database: Database("test") }).pipe(
    Layer.provideMerge(
        WasmEngine.layerWorker({ storage: "memory", createWorker: () => new WorkerAgent() }),
    ),
);

declare global {
    interface Window {
        /** Runs one query on a client that lives for this call. */
        query: (text: string) => Promise<unknown>;
    }
}

if (typeof window !== "undefined") {
    Object.assign(window, surrealdb);

    window.query = (text) =>
        Effect.runPromise(
            Effect.gen(function* () {
                const db = yield* Surreal;
                return yield* db.query(text);
            }).pipe(Effect.provide(Live)),
        );

    console.log(
        "%cTip: %cUse the %cquery(text)%c function to run a query on the embedded engine",
        "color: #007bff; font-weight: bold",
        "",
        "color: #eee; font-weight: bold; font-family: monospace",
        "",
    );
}

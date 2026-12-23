import { Database, Namespace, RecordId, Surreal } from "@surrealdb/effect";
import { NodeEngine } from "@surrealdb/node";
import { Effect, Layer } from "effect";

// The client over the embedded engine, in memory. The engine's layer provides the transport and
// its capabilities; `provideMerge` keeps them in the client's layer.
const Live = Surreal.layer({ namespace: Namespace("test"), database: Database("test") }).pipe(
    Layer.provideMerge(NodeEngine.layer({ storage: "memory" })),
);

const program = Effect.gen(function* () {
    const db = yield* Surreal;
    const result = yield* db.upsert(new RecordId("test", 1), {
        content: { name: "John", value: Math.random() },
    });
    console.log("Result =", result);
});

await Effect.runPromise(program.pipe(Effect.provide(Live)));

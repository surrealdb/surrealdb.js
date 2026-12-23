import {
    type Capability,
    Database,
    Namespace,
    type QueryChunk,
    Surreal,
    type SurrealTransport,
} from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
/** The chunks of one query streamed with every kind of trace asked for, over an engine's layer. */
export const streamed = <E>(
    engine: Layer.Layer<SurrealTransport | Capability.Streaming, E>,
    text: string,
): Promise<ReadonlyArray<QueryChunk>> =>
    Effect.runPromise(
        Effect.scoped(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.use({ namespace: Namespace("main"), database: Database("main") });
                    return yield* Stream.runCollect(db.queryStream(text, { trace: [] }));
                }),
                Surreal.layer().pipe(Layer.provideMerge(engine)),
            ),
        ),
    );

/**
 * `StreamView#return` and `#throw` (2.2.2's async iterator of a streamed query), as an Effect
 * `Stream` of `queryRows`: leaving it early interrupts the transport's stream, whose finalizer
 * runs, before the rest is read; a failed statement is in the stream's error channel.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { readServerError } from "../../../../sdk/src/internal/server-error.ts";
import { queryable } from "../../../../sdk/src/Query.ts";
import type { Route } from "../../../../sdk/src/Route.ts";
import type { StreamChunk } from "../../../../sdk/src/transport/Transport.ts";
import { scripted } from "../client/scripted.ts";

const over = (chunks: Stream.Stream<StreamChunk>) => {
    const { transport } = scripted();
    const route: Route = {
        transport,
        session: undefined,
        transaction: undefined,
        admit: Effect.void,
    };
    const db = queryable<never>(route);
    const streaming = Layer.succeed(Capability.Streaming, {
        capability: "streaming",
        connection: transport.connection,
        stream: () => chunks,
    });
    return { db, streaming };
};

describe("a row stream left early", () => {
    test("ends the transport's stream at once: its finalizer runs, though it has no end", async () => {
        const ended: Array<string> = [];
        // A source with no end: the read finishes only if leaving it early ends it.
        const source = Stream.iterate(0, (batch) => batch + 1).pipe(
            Stream.map(
                (batch): StreamChunk => ({
                    kind: "rows",
                    statement: 0,
                    batch,
                    rows: [{ n: batch }],
                }),
            ),
            Stream.ensuring(Effect.sync(() => ended.push("ended"))),
        );
        const { db, streaming } = over(source);
        const rows = await Effect.runPromise(
            Effect.provide(
                Stream.runCollect(Stream.take(db.queryRows("SELECT n FROM t"), 1)),
                streaming,
            ),
        );
        expect(Array.from(rows)).toEqual([{ n: 0 }]);
        expect(ended).toEqual(["ended"]);
    });

    test("a failed statement is the stream's failure", async () => {
        const first: StreamChunk = { kind: "rows", statement: 0, batch: 0, rows: [{ n: 1 }] };
        const failed: StreamChunk = {
            kind: "failed",
            statement: 0,
            batch: 1,
            error: readServerError({ code: -32000, kind: "Thrown", message: "no" }),
        };
        const { db, streaming } = over(Stream.make(first, failed));
        const exit = await Effect.runPromiseExit(
            Effect.provide(Stream.runCollect(db.queryRows("SELECT n FROM t")), streaming),
        );
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" ? found.value._tag : undefined).toBe("SurrealThrownError");
    });
});

describe("a row stream pulled", () => {
    test("Stream.toPull in a scope gives the rows batch by batch, then the end", async () => {
        const batches: ReadonlyArray<StreamChunk> = [
            { kind: "rows", statement: 0, batch: 0, rows: [{ n: 1 }] },
            { kind: "rows", statement: 0, batch: 1, rows: [{ n: 2 }] },
            { kind: "finished", statement: 0, batch: 2 },
        ];
        const { db, streaming } = over(Stream.fromIterable(batches));
        const pulled = await Effect.runPromise(
            Effect.provide(
                Effect.scoped(
                    Effect.gen(function* () {
                        const pull = yield* Stream.toPull(db.queryRows("SELECT n FROM t"));
                        const got: Array<unknown> = [];
                        for (;;) {
                            const next = yield* Effect.exit(pull);
                            if (Exit.isFailure(next)) break;
                            got.push(...next.value);
                        }
                        return got;
                    }),
                ),
                streaming,
            ),
        );
        expect(pulled).toEqual([{ n: 1 }, { n: 2 }]);
    });

    test("each row is the decoder's, and a row it refuses fails the stream as SurrealDecodeError", async () => {
        const batches: ReadonlyArray<StreamChunk> = [
            { kind: "rows", statement: 0, batch: 0, rows: [{ n: 1 }] },
            { kind: "rows", statement: 0, batch: 1, rows: [{ n: "two" }] },
        ];
        const { db, streaming } = over(Stream.fromIterable(batches));
        const decoder = Schema.Struct({ n: Schema.Number });
        const exit = await Effect.runPromiseExit(
            Effect.provide(
                Stream.runCollect(db.queryRows("SELECT n FROM t", { decoder })),
                streaming,
            ),
        );
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" ? found.value._tag : undefined).toBe("SurrealDecodeError");
    });
});

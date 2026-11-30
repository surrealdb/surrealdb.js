/**
 * The scope of a loop of the Promise facade (rows `StreamView#Symbol.asyncIterator` and
 * `StreamView#Symbol.asyncDispose` of `v3/PARITY.md`): a loop that reaches the end of its stream
 * closes the scope it opened, as one left early does. `unit/promise/iterate.test.ts` marks the
 * end with `Stream.ensuring`, which runs when the stream ends whether or not the scope closes; a
 * finalizer the stream adds to its scope runs only when that scope closes.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { iterate } from "../../../../sdk/src/promise/iterate.ts";
import { makeRunner } from "../promise/support.ts";

/** Three elements, and a finalizer in the scope the stream is run in. */
const scoped = (closed: Array<string>) =>
    Stream.unwrap(
        Effect.as(
            Effect.addFinalizer(() => Effect.sync(() => closed.push("closed"))),
            Stream.make(1, 2, 3),
        ),
    );

describe("the scope of a loop", () => {
    test("is closed when the loop reaches the end of its stream", async () => {
        const closed: Array<string> = [];
        const seen: Array<number> = [];
        for await (const row of iterate(makeRunner(), scoped(closed))) seen.push(row);
        expect(seen).toEqual([1, 2, 3]);
        expect(closed).toEqual(["closed"]);
    });

    test("is closed when the loop is left early", async () => {
        const closed: Array<string> = [];
        for await (const row of iterate(makeRunner(), scoped(closed))) {
            if (row === 2) break;
        }
        expect(closed).toEqual(["closed"]);
    });
});

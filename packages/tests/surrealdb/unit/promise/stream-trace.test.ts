/**
 * The facade's `queryStream` takes the core's `trace` (2.2.2's `trace(kinds).stream()`): the
 * option reaches the core as it was given, and the facade's own `signal` does not.
 */
import { describe, expect, test } from "bun:test";
import * as Facade from "../../../../sdk/src/promise/index.ts";
import { fakeLayerWithAll, type Reached } from "./fake.ts";

describe("a streamed query's trace through the Promise facade", () => {
    test("trace reaches the core's queryStream, and signal does not", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayerWithAll(reached));
        const signal = new AbortController().signal;
        const chunks: Array<unknown> = [];
        for await (const chunk of db.queryStream("RETURN 1", { trace: ["links"], signal })) {
            chunks.push(chunk);
        }
        expect(reached).toEqual([
            { name: "queryStream", args: ["RETURN 1", { trace: ["links"] }] },
        ]);
        expect(chunks).toHaveLength(1);
    });
});

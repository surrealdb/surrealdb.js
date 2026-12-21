import { describe, expect, test } from "bun:test";
import { RecordId } from "@surrealdb/effect";
import { NodeEngine } from "../../../../node/src-ts/index.ts";
import { streamed } from "./streamed.ts";

const post1 = new RecordId("post", 1);
describe("trace on streamed frames (2.x unit/streaming/trace.test.ts)", () => {
    test("the addon's engine reports it on the chunk of the frame it came with", async () => {
        const chunks = await streamed(
            NodeEngine.layer({ storage: "memory" }),
            [
                "CREATE post:1",
                "RELATE post:1->tagged:a->tag:rust",
                "LET $a = 1",
                "SELECT ->tagged->tag AS tags FROM post",
            ].join("; "),
        );
        expect(chunks.map((chunk) => [chunk.kind, chunk.statement])).toEqual([
            ["rows", 0],
            ["finished", 0],
            ["rows", 1],
            ["finished", 1],
            ["single", 2],
            ["rows", 3],
            ["finished", 3],
        ]);
        expect(chunks[4]?.kind === "single" && chunks[4].trace?.variables).toEqual({ a: 1 });
        expect(chunks[5]?.kind === "rows" && chunks[5].trace?.relations).toEqual([
            { in: post1, edge: new RecordId("tagged", "a"), out: new RecordId("tag", "rust") },
        ]);
        // A frame which reported none gives a chunk with none, rather than the last one.
        expect(chunks[0]).not.toHaveProperty("trace");
        expect(chunks[6]).not.toHaveProperty("trace");
    });
});

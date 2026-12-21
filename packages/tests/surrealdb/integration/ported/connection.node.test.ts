import { afterAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database, Namespace, Surreal } from "@surrealdb/effect";
import { NodeEngine } from "@surrealdb/node";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { run, suite } from "../harness.ts";

const folders: Array<string> = [];
afterAll(() => {
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

run(
    suite({
        name: "connection to a file store",
        targets: ["node"],
        tests: [
            {
                name: "surrealkv sequential connects release the file lock on close",
                run: Effect.gen(function* () {
                    const folder = mkdtempSync(join(tmpdir(), "surrealkv-next-"));
                    folders.push(folder);
                    const engine = NodeEngine.layer({
                        storage: `surrealkv://${join(folder, "db")}`,
                    });
                    const client = Layer.provide(
                        Surreal.layer({ namespace: Namespace("test"), database: Database("test") }),
                        engine,
                    );
                    const once = Effect.scoped(
                        Effect.provide(
                            Effect.gen(function* () {
                                const db = yield* Surreal;
                                return yield* db.query("RETURN 1");
                            }),
                            client,
                        ),
                    );
                    expect(yield* once).toStrictEqual([1]);
                    expect(yield* once).toStrictEqual([1]);
                }),
            },
            {
                name: "a surrealkv store that cannot be made fails the layer",
                run: Effect.gen(function* () {
                    const exit = yield* Effect.exit(
                        Effect.scoped(
                            Layer.build(
                                NodeEngine.layer({
                                    storage: "surrealkv:///proc/nonexistent/cannot-create-this/db",
                                }),
                            ),
                        ),
                    );
                    const error = Exit.findErrorOption(exit);
                    expect(error._tag === "Some" && error.value._tag).toBe("SurrealConnectError");
                }),
            },
        ],
    }),
);

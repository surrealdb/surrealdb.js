/**
 * `NodeEngine.layer` against the addon's engine, in memory and on disk. No server, no network.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { RecordId, SurrealCallTerminatedError, SurrealTransport } from "surrealdb";
import nodePackage from "../../../../node/package.json";
import { NodeEngine } from "../../../../node/src-ts/index.ts";
import { against, engineSuite } from "./suite.ts";

engineSuite(
    "NodeEngine.layer",
    () => NodeEngine.layer({ storage: "memory" }),
    () => NodeEngine.layer({ storage: "memory", engine: { defaults: false } }),
);

describe("NodeEngine", () => {
    test("reports the version of SurrealDB the addon embeds", async () => {
        const version = await Effect.runPromise(NodeEngine.version);
        expect(version).toMatch(/^\d+\.\d+\.\d+/);
    });

    // Ported from 2.x `integration/engine-version.test.ts`: `engineVersion()` is `NodeEngine.version`.
    test("reports the engine this repository is tested against", async () => {
        const version = await Effect.runPromise(NodeEngine.version);
        expect(version).toBe(nodePackage.devDependencies["@surrealdb/node-native"]);
    });

    test("frees a file-backed store when the layer closes, so it opens again with its data", async () => {
        const directory = mkdtempSync(join(tmpdir(), "surrealdb-node-"));
        try {
            const layer = () => NodeEngine.layer({ storage: `surrealkv://${directory}` });
            const call = (text: string) =>
                Effect.flatMap(SurrealTransport, (transport) =>
                    Effect.andThen(
                        transport.request({ method: "use", params: ["main", "main"] }),
                        transport.request({ method: "query", params: [text] }),
                    ),
                );
            await against(layer(), call("CREATE kept:1"));
            const answer = await against(layer(), call("SELECT VALUE id FROM kept"));
            expect(answer).toMatchObject([{ result: [new RecordId("kept", 1)] }]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    test("A-R14: closing the layer ends a call in flight as `closed`, and frees its store", async () => {
        const directory = mkdtempSync(join(tmpdir(), "surrealdb-node-"));
        try {
            const layer = () => NodeEngine.layer({ storage: `surrealkv://${directory}` });
            const { inFlight, closeTook } = await Effect.runPromise(
                Effect.gen(function* () {
                    const scope = yield* Scope.make();
                    const context = yield* Scope.provide(Layer.build(layer()), scope);
                    const transport = Context.get(context, SurrealTransport);
                    yield* transport.request({ method: "use", params: ["main", "main"] });
                    const call = yield* Effect.forkChild(
                        Effect.exit(
                            transport.request({
                                method: "query",
                                params: ["SLEEP 450ms; RETURN 8"],
                            }),
                        ),
                    );
                    yield* Effect.sleep("50 millis");
                    const started = performance.now();
                    yield* Scope.close(scope, Exit.void);
                    const closeTook = performance.now() - started;
                    return { inFlight: yield* Fiber.join(call), closeTook };
                }),
            );
            // The close does not wait for the statement the engine still runs: 400 ms are left.
            expect(closeTook).toBeLessThan(150);
            const found = Exit.findErrorOption(inFlight);
            const error = found._tag === "Some" ? found.value : undefined;
            expect(error).toBeInstanceOf(SurrealCallTerminatedError);
            expect(error instanceof SurrealCallTerminatedError && error.reason).toBe("closed");
            // The engine was released: its store is unlocked once that statement ends.
            await Effect.runPromise(Effect.sleep("1 second"));
            const answer = await against(
                layer(),
                Effect.flatMap(SurrealTransport, (transport) =>
                    transport.request({ method: "query", params: ["RETURN 1"] }),
                ),
            );
            expect(answer).toMatchObject([{ result: 1 }]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });
});

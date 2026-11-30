/**
 * Bundle the WebAssembly engine.
 *
 * There is nothing to compile here: the module is published separately as
 * `@surrealdb/wasm-native`, built from the engine it embeds in the SurrealDB
 * repository. This package is the engine's transport layers that wrap it, so the
 * build is two bundles, the entry and the Web Worker script beside it, where the
 * entry looks for it, and a declaration file. ES modules only.
 *
 * `surrealdb` and `effect` are peers and stay external, so the application has one copy of each.
 * `@surrealdb/sqon` is built in, as the core builds it in: the core does not export its codec.
 * The worker script reaches neither `surrealdb` nor `effect`.
 */

import { rolldown } from "rolldown";

console.log("🔨 Generating the package bundles");

const bundle = await rolldown({
    input: "./src-ts/index.ts",
    external: ["surrealdb", "@surrealdb/wasm-native", /^effect(\/|$)/],
});
await bundle.write({ format: "esm", file: "./dist/index.mjs" });

const worker = await rolldown({
    input: "./src-ts/worker/worker-agent.ts",
    external: ["@surrealdb/wasm-native"],
});
await worker.write({ format: "esm", file: "./dist/worker-agent.mjs" });

const types = Bun.spawn(
    [
        "bunx",
        "dts-bundle-generator",
        "--project",
        "tsconfig.types.json",
        "--no-check",
        "--disable-symlinks-following",
        "--export-referenced-types",
        "false",
        "-o",
        "./dist/index.d.ts",
        "./src-ts/index.ts",
    ],
    { stdout: "inherit", stderr: "inherit" },
);

if ((await types.exited) !== 0) process.exit(1);

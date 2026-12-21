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
 * The value classes and the codec come from `surrealdb`, never from `@surrealdb/sqon`, so that a
 * value the engine decodes is the class `surrealdb` exports: the build refuses a bundle that holds
 * a module of sqon (`../node/bundle-guard.ts`, decision 4). The worker script reaches neither
 * `surrealdb` nor `effect`, and passes the engine's bytes through without decoding them.
 */

import { writeEngineBundle } from "../node/bundle-guard.ts";

console.log("🔨 Generating the package bundles");

await writeEngineBundle(
    "./src-ts/index.ts",
    ["@surrealdb/effect", "@surrealdb/wasm-native", /^effect(\/|$)/],
    { format: "esm", file: "./dist/index.mjs" },
);

await writeEngineBundle("./src-ts/worker/worker-agent.ts", ["@surrealdb/wasm-native"], {
    format: "esm",
    file: "./dist/worker-agent.mjs",
});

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

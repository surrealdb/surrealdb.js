/**
 * Bundle the Node engine.
 *
 * There is nothing to compile here: the native addon is published separately as
 * `@surrealdb/node-native`, built from the engine it embeds in the SurrealDB
 * repository. This package is the engine's transport layer that wraps it, so the
 * build is a bundle and a declaration file. ES modules only.
 *
 * `surrealdb` and `effect` are peers and stay external, so the application has one copy of each;
 * the addon resolves its own binary. The value classes and the codec come from `surrealdb`, never
 * from `@surrealdb/sqon`, so that a value the engine decodes is the class `surrealdb` exports:
 * the build refuses a bundle that holds a module of sqon (`bundle-guard.ts`, decision 4).
 */

import { writeEngineBundle } from "./bundle-guard.ts";

console.log("🔨 Generating the package bundle");

await writeEngineBundle(
    "./src-ts/index.ts",
    ["@surrealdb/effect", "@surrealdb/node-native", /^effect(\/|$)/],
    { format: "esm", file: "./dist/index.mjs" },
);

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

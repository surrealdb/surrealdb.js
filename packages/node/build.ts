/**
 * Bundle the Node engine.
 *
 * There is nothing to compile here: the native addon is published separately as
 * `@surrealdb/node-native`, built from the engine it embeds in the SurrealDB
 * repository. This package is the engine's transport layer that wraps it, so the
 * build is a bundle and a declaration file. ES modules only.
 *
 * `surrealdb` and `effect` are peers and stay external, so the application has one copy of each;
 * the addon resolves its own binary. `@surrealdb/sqon` is built in, as the core builds it in: the
 * core does not export its codec.
 */

import { rolldown } from "rolldown";

console.log("🔨 Generating the package bundle");

const bundle = await rolldown({
    input: "./src-ts/index.ts",
    external: ["surrealdb", "@surrealdb/node-native", /^effect(\/|$)/],
});

await bundle.write({ format: "esm", file: "./dist/index.mjs" });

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

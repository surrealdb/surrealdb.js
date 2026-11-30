import { rolldown } from "rolldown";

// `effect` and `surrealdb` are peers: the application holds the one copy of each, so neither is
// bundled. Effect 4 is ESM only, and so is this package.
const bundle = await rolldown({
    input: "./src/index.ts",
    external: [/^effect(\/.*)?$/, "surrealdb"],
});

await bundle.write({ format: "esm", file: "./dist/effect.mjs" });

const task = Bun.spawn(
    [
        "bunx",
        "dts-bundle-generator",
        "-o",
        "./dist/effect.d.ts",
        "./src/index.ts",
        "--project",
        "./tsconfig.build.json",
        "--no-check",
        "--export-referenced-types",
        "false",
        "--external-imports",
        "effect",
        "surrealdb",
    ],
    {
        stdout: "inherit",
        stderr: "inherit",
        async onExit(_, exitCode) {
            if (exitCode !== 0) process.exit(exitCode);
        },
    },
);

await task.exited;

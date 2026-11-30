import { rolldown } from "rolldown";

// ES module only: the 3.0 packages do not ship CommonJS.
const bundle = await rolldown({
    input: "./src/index.ts",
});
await bundle.write({ format: "esm", file: "./dist/connection.mjs" });

// The declaration bundler needs the older TypeScript compiler interface, which it carries itself.
const task = Bun.spawn(
    [
        "bunx",
        "dts-bundle-generator",
        "-o",
        "./dist/connection.d.ts",
        "./src/index.ts",
        "--no-check",
        "--external-imports",
        "@surrealdb/sqon",
        "--export-referenced-types",
        "false",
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

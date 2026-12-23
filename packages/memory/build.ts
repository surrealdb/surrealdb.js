import { rolldown } from "rolldown";

const bundle = await rolldown({
    input: "./src/index.ts",
});

await bundle.write({ format: "esm", file: "./dist/memory.mjs" });
await bundle.write({ format: "cjs", file: "./dist/memory.cjs" });

const task = Bun.spawn(
    [
        "bunx",
        "dts-bundle-generator",
        "--project",
        "tsconfig.types.json",
        "-o",
        "./dist/memory.d.ts",
        "./src/index.ts",
        "--no-check",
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

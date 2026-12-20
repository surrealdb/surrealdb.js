import { rolldown } from "rolldown";

// `effect` and `surrealdb` are peers: the application holds the one copy of each, so neither is
// bundled. Effect 4 is ESM only, and so is this package.
for (const [input, file] of [
    ["./src/index.ts", "./dist/effect.mjs"],
    ["./src/schema.ts", "./dist/schema.mjs"],
]) {
    const bundle = await rolldown({ input, external: [/^effect(\/.*)?$/, "surrealdb"] });
    await bundle.write({ format: "esm", file });
}

const declarations = (output: string, input: string) =>
    Bun.spawn(
        [
            "bunx",
            "dts-bundle-generator",
            "-o",
            output,
            input,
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
    ).exited;

await declarations("./dist/effect.d.ts", "./src/index.ts");
await declarations("./dist/schema.d.ts", "./src/schema.ts");

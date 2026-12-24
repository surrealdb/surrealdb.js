import { type RolldownBuild, rolldown } from "rolldown";
import { bundleEntry, core, exportDifferences, repeatedDeclarations } from "./build-guard.ts";

// The client. ES modules only. Effect is a peer and stays external: an application must have one copy. `@surrealdb/connection` is
// built into the core entry, as `@surrealdb/sqon` is.
//
// The classes, service keys and private type keys of the client must exist once, whatever entry
// loaded them: an error caught through `surrealdb/promise` has to be the class that
// `surrealdb` exports. So the core entry is built alone, and every other entry reaches it
// through the package's own name, which stays external here and becomes an import of the core's
// file. An entry that pulled a core module in by a relative path would get a second copy, and
// the build refuses it.
const effect = /^effect(\/|$)/;
const entries = {
    schema: "./src/schema/index.ts",
    promise: "./src/promise/index.ts",
    testing: "./src/testing/index.ts",
};

const publicValues = new Map<string, ReadonlyArray<string>>();
const write = async (bundle: RolldownBuild, name: string) => {
    const { output } = await bundle.write({ format: "esm", file: `./dist/${name}.mjs` });
    publicValues.set(
        `./dist/${name}.d.ts`,
        output.flatMap((item) => (item.type === "chunk" && item.isEntry ? item.exports : [])),
    );
};

const coreBundle = await rolldown({ input: "./src/index.ts", external: [effect] });
await write(coreBundle, "index");

for (const [name, input] of Object.entries(entries)) {
    // Everything in the bundle must come from the entry's own directory. A core module, or a
    // package that is built into the core, would be a second copy. `bun run v3:imports` checks
    // the same rule on the source, where it also sees an import of a type. The bundle is made
    // in memory and checked before anything is written.
    const output = { format: "esm", file: `./dist/${name}.mjs` } as const;
    const { bundle: entryBundle, copied } = await bundleEntry(input, `./src/${name}`, output);
    if (copied.length > 0) {
        console.error(
            `The ${name} entry copies core modules. Import them from "${core}" instead:\n  ${copied.join("\n  ")}`,
        );
        process.exit(1);
    }
    await write(entryBundle, name);
}

/** Bundles the declarations of one entry. The bundler carries its own TypeScript. */
async function declarations(input: string, output: string, external: boolean): Promise<void> {
    const task = Bun.spawn(
        [
            "bunx",
            "dts-bundle-generator",
            // An entry other than the core resolves the package's own name to the built core,
            // and keeps it as an import, so its declarations name the core's types and do not
            // repeat them.
            ...(external
                ? ["--project", "tsconfig.entries.json", "--disable-symlinks-following"]
                : ["--project", "tsconfig.types.json"]),
            "-o",
            output,
            input,
            "--no-check",
            "--export-referenced-types",
            "false",
        ],
        { stdout: "inherit", stderr: "inherit" },
    );
    const exitCode = await task.exited;
    if (exitCode !== 0) process.exit(exitCode);
}

await declarations("./src/index.ts", "./dist/index.d.ts", false);

// The declarations of another entry must name the core's classes and keys, not declare them
// again: a second declaration of a class or of a private key is a different type. What counts
// is what the core exports and every private key it declares. A declaration that repeats one
// is removed, so that no bad file is left behind.
const coreText = await Bun.file("./dist/index.d.ts").text();
for (const [name, input] of Object.entries(entries)) {
    const file = `./dist/${name}.d.ts`;
    await declarations(input, file, true);
    const repeated = repeatedDeclarations(coreText, await Bun.file(file).text());
    if (repeated.length > 0) {
        await Bun.file(file).delete();
        console.error(
            `The declarations of the ${name} entry repeat what the core declares: ${repeated.join(", ")}`,
        );
        process.exit(1);
    }
}

const differences = exportDifferences(publicValues);
if (differences.length > 0) {
    for (const path of publicValues.keys()) await Bun.file(path).delete();
    console.error(differences.join("\n"));
    process.exit(1);
}

/**
 * The vitest config that runs the suites of `packages/tests/surrealdb` under Node 22.19, unchanged
 * (`bun run v3:runtime:node:suites`, `scripts/v3-runtime-node-suites.ts`): `bun:test` and `bun`
 * are aliased to the adapters beside this file, and what Bun adds to `import.meta` is written in.
 * Plain data, with no import of vitest: the runner is run by `bunx` at a pinned version and is not
 * a dependency of the workspace.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bunOnlyFiles } from "./bun-only.ts";

const here = dirname(fileURLToPath(import.meta.url));
const suites = join(here, "../..");
const root = join(suites, "../../..");

/**
 * The `paths` of the root `tsconfig.json`, which Bun follows: each package's name to its source,
 * so that a suite and the module it tests share one copy of the SDK, as under Bun.
 */
const paths = (): ReadonlyArray<{ readonly find: RegExp; readonly replacement: string }> => {
    const text = readFileSync(join(root, "tsconfig.json"), "utf8");
    const block = /"paths":\s*\{([^}]*)\}/.exec(text)?.[1] ?? "";
    return [...block.matchAll(/"([^"]+)":\s*\["([^"]+)"\]/g)].map(([, name = "", path = ""]) => ({
        find: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
        replacement: join(root, path, "index.ts"),
    }));
};

/** The files of each set: those of `bun run v3:unit`, and those of `bun run v3:integration`. */
export const sets = {
    unit: ["unit/**/*.test.ts", "fault/**/*.test.ts"],
    integration: [
        "integration/**/*.test.ts",
        "unit/transport/server.integration.ts",
        "unit/machine/server.integration.ts",
        "unit/client/tx-live-port.server.ts",
        "unit/promise/client.server.ts",
    ],
} as const;

const set = process.env.V3_SUITES === "integration" ? sets.integration : sets.unit;

export default {
    root: suites,
    resolve: {
        alias: [
            { find: /^bun:test$/, replacement: join(here, "bun-test.ts") },
            { find: /^bun$/, replacement: join(here, "bun.ts") },
            ...paths(),
        ],
    },
    plugins: [
        {
            name: "bun-import-meta",
            enforce: "pre",
            transform(code: string, id: string) {
                if (!id.endsWith(".ts")) return undefined;
                // One pattern, so that this file's own text of it is not rewritten.
                const written = code.replace(/\bimport\.meta\.(dir|main|env)\b/g, (_, name) =>
                    name === "dir"
                        ? JSON.stringify(dirname(id))
                        : name === "main"
                          ? "false"
                          : "process.env",
                );
                return written === code ? undefined : written;
            },
        },
    ],
    test: {
        include: [...set],
        exclude: [...bunOnlyFiles.keys()],
        setupFiles: [join(here, "setup.ts")],
        pool: "forks",
        // Bun's default is 5 s. Under Node the property tests of the connection machine take up
        // to 9 s each (about 1 s under Bun), so the Node run gives every test 30 s.
        testTimeout: 30_000,
        hookTimeout: 30_000,
    },
};

/**
 * Tests of the pure parts of `bun run v3:runtime:<runtime>` (`v3/GOAL.md`, check 11). The runs
 * themselves need a server and the runtime, so they are the scripts, not tests here.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
    builtEntryOf,
    builtSdk,
    commandOf,
    isRuntime,
    runtimes,
    sdkDist,
    tests,
} from "../../../../../scripts/v3-runtime.ts";
import { findBrowser, pageUrl } from "../../../../../scripts/v3-runtime-chromium.ts";
import { workerdConfig } from "../../../../../scripts/v3-runtime-workerd.ts";

describe("the runtime program", () => {
    test("imports nothing of one runtime, so that every runtime runs the same file", () => {
        const allowed: Record<string, ReadonlyArray<string>> = {
            "program.ts": ["@surrealdb/effect", "./facade.ts"],
            "facade.ts": ["@surrealdb/effect", "@surrealdb/effect/promise", "./program.ts"],
        };
        for (const [file, names] of Object.entries(allowed)) {
            const source = readFileSync(join(tests, "runtime", file), "utf8");
            const imports = [...source.matchAll(/^import\s+(?:[^;]*?\sfrom\s+)?"([^"]+)";/gms)].map(
                (match) => match[1] ?? "",
            );
            expect(imports.length).toBeGreaterThan(0);
            expect(
                imports.filter((name) => !/^effect\/\w+$/.test(name) && !names.includes(name)),
            ).toEqual([]);
            const code = source.replace(/\/\*\*[\s\S]*?\*\/|\/\/.*$/gm, "");
            expect(code).not.toMatch(/\b(process|Bun|Deno|window|document|require)\b/);
        }
    });

    test("each runtime with a command line runs the same entry", () => {
        const entry = join(tests, "runtime/cli.ts");
        for (const runtime of runtimes) {
            expect(commandOf(runtime, "/bin/bun").at(-1)).toBe(entry);
        }
        expect(commandOf("bun", "/bin/bun")[0]).toBe("/bin/bun");
    });

    test("an unknown runtime is refused by name", () => {
        expect(isRuntime("node")).toBe(true);
        expect(isRuntime("rhino")).toBe(false);
        expect(isRuntime(undefined)).toBe(false);
    });
});

describe("the workerd smoke test", () => {
    test("serves one Worker on the port given, with a network that reaches the local server", () => {
        const config = workerdConfig(41234);
        expect(config).toContain('address = "127.0.0.1:41234"');
        expect(config).toContain('globalOutbound = "local"');
        expect(config).toMatch(/name = "local", network = \(allow = \[[^\]]*"local"/);
    });
});

describe("a program Bun runs or bundles", () => {
    test("takes surrealdb and each of its entries from the built package, not the source", () => {
        expect(builtEntryOf("@surrealdb/effect")).toBe(join(sdkDist, "index.mjs"));
        expect(builtEntryOf("@surrealdb/effect/promise")).toBe(join(sdkDist, "promise.mjs"));
        expect(builtEntryOf("surrealdb-other")).toBeUndefined();
        expect(builtEntryOf("effect/Effect")).toBeUndefined();
    });
});

describe("the bundles of the runtime program", () => {
    // Needs the built SDK, as `v3:unit` does: `bun run build:sdk`.
    test("hold the built SDK and none of its source, for each runtime Bun bundles for", async () => {
        for (const [entry, target] of [
            ["cli.ts", "bun"],
            ["browser.ts", "browser"],
            ["workerd.ts", "browser"],
        ] as const) {
            const bundle = await Bun.build({
                entrypoints: [join(tests, "runtime", entry)],
                target,
                format: "esm",
                plugins: [builtSdk],
            });
            expect(bundle.success).toBe(true);
            const text = await bundle.outputs[0]?.text();
            expect(text).toContain("sdk/dist/index.mjs");
            expect(text).toContain("sdk/dist/promise.mjs");
            expect(text).not.toContain("sdk/src/");
        }
    }, 60_000);
});

describe("the record of what runs where (check 11)", () => {
    const root = join(tests, "../../..");
    const parity = readFileSync(join(root, "v3/PARITY.md"), "utf8");
    const section = parity.slice(parity.indexOf("## Runtimes"));
    const workflow: unknown = Bun.YAML.parse(
        readFileSync(join(root, ".github/workflows/check.yml"), "utf8"),
    );
    const matrix = (): ReadonlyArray<string> => {
        const jobs =
            typeof workflow === "object" && workflow !== null
                ? Reflect.get(workflow, "jobs")
                : undefined;
        const runtime =
            typeof jobs === "object" && jobs !== null ? Reflect.get(jobs, "runtime") : undefined;
        const strategy =
            typeof runtime === "object" && runtime !== null
                ? Reflect.get(runtime, "strategy")
                : undefined;
        const values =
            typeof strategy === "object" && strategy !== null
                ? Reflect.get(Reflect.get(strategy, "matrix") ?? {}, "runtime")
                : undefined;
        return Array.isArray(values)
            ? values.filter((value): value is string => typeof value === "string")
            : [];
    };

    test("v3/PARITY.md records React Native and Deno as tested or not tested", () => {
        expect(section.startsWith("## Runtimes")).toBe(true);
        expect(section).toMatch(/\*\*React Native\*\*: (not )?tested/);
        expect(section).toMatch(/\*\*Deno [\d.]+\*\*: (not )?tested/);
    });

    test("each runtime CI runs the program on is recorded, with its script", () => {
        expect(matrix()).toEqual(["node", "bun", "deno", "chromium", "workerd"]);
        for (const runtime of matrix()) expect(section).toContain(`\`v3:runtime:${runtime}\``);
    });
});

describe("the Chromium run", () => {
    test("gives the page the server's addresses, on an origin that is not the server's", () => {
        const url = new URL(
            pageUrl(41000, { ws: "ws://127.0.0.1:42000", http: "http://127.0.0.1:42000" }),
        );
        expect(url.origin).toBe("http://127.0.0.1:41000");
        expect(url.searchParams.get("ws")).toBe("ws://127.0.0.1:42000");
        expect(url.searchParams.get("http")).toBe("http://127.0.0.1:42000");
    });

    test("runs the browser CHROME_BIN names, before any it would find", () => {
        expect(findBrowser("/opt/browsers/chromium")).toBe("/opt/browsers/chromium");
    });
});

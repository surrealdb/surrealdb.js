/**
 * `WasmEngine.layerWorker` and `layerLocal` in a real browser: headless Chromium, with the worker
 * made from the default script, `dist/worker-agent.mjs`, and a store in IndexedDB.
 *
 * Not part of `v3:unit`: it needs a browser and the built packages. Build the SDK and the WASM
 * package first (`bun run build:sdk`, `bun run build:wasm`), then run
 * `bun run v3:runtime:wasm-browser`, which runs it by its path, as the `test-wasm-browser` job
 * of `check.yml` does. It finds
 * Chromium, Chrome or Edge, or takes the executable from `CHROME_BIN`.
 *
 * The page is bundled from the built entries, as an application's bundler would, with the
 * worker script copied beside the entry, where the entry looks for it. Bun serves the page and
 * the engine's WebAssembly on a local port, the browser runs the program, and the program posts
 * what each check saw back to the server. Nothing leaves the machine.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BunPlugin, Subprocess } from "bun";
import { builtSdk } from "../../../../../../scripts/v3-runtime.ts";
import type { Seen } from "./page.ts";

const root = join(import.meta.dir, "../../../../../..");
const wasmDist = join(root, "packages/wasm/dist");
const native = join(root, "node_modules/@surrealdb/wasm-native/dist/index_bg.wasm");

/** The browser to run: `CHROME_BIN`, or the first one found. */
const browser = (): string => {
    const named = process.env.CHROME_BIN;
    if (named !== undefined) return named;
    const candidates = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ...["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].flatMap(
            (name) => Bun.which(name) ?? [],
        ),
    ];
    const found = candidates.find((path) => existsSync(path));
    if (found === undefined) {
        throw new Error("no browser found: set CHROME_BIN to a Chromium, Chrome or Edge");
    }
    return found;
};

/** The page imports the engine's source for its types; the bundle takes the built entry. */
const builtEntry: BunPlugin = {
    name: "the built @surrealdb/wasm",
    setup: (build) => {
        build.onResolve({ filter: /wasm\/src-ts\/index\.ts$/ }, () => ({
            path: join(wasmDist, "index.mjs"),
        }));
    },
};

const results: Array<Seen> = [];
let finished: (() => void) | undefined;
const done = new Promise<void>((resolve) => {
    finished = resolve;
});

let folder: string | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
let chrome: Subprocess | undefined;

beforeAll(async () => {
    for (const file of ["index.mjs", "worker-agent.mjs"]) {
        if (!existsSync(join(wasmDist, file))) {
            throw new Error(`${file} is not built: run \`bun run build:wasm\` first`);
        }
    }
    const out = mkdtempSync(join(tmpdir(), "surrealdb-browser-"));
    folder = out;

    const page = await Bun.build({
        entrypoints: [join(import.meta.dir, "page.ts")],
        outdir: out,
        naming: "page.js",
        target: "browser",
        format: "esm",
        // The engine's built entry, and the SDK's: Bun would take the SDK's source from the
        // workspace's tsconfig paths.
        plugins: [builtEntry, builtSdk],
    });
    // The worker script as the package builds it, bundled for the browser and placed where the
    // entry's default `createWorker` looks for it: beside the module that holds the entry.
    const worker = await Bun.build({
        entrypoints: [join(wasmDist, "worker-agent.mjs")],
        outdir: out,
        naming: "worker-agent.mjs",
        target: "browser",
        format: "esm",
    });
    for (const build of [page, worker]) {
        if (!build.success) throw new AggregateError(build.logs, "the page did not bundle");
    }

    const html = '<!doctype html><script type="module" src="/page.js"></script>';
    server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (request) => {
            const { pathname } = new URL(request.url);
            if (pathname === "/result") {
                const seen: Seen = await request.json();
                if (seen.name === "done") finished?.();
                else results.push(seen);
                return new Response(null, { status: 204 });
            }
            if (pathname === "/") {
                return new Response(html, { headers: { "Content-Type": "text/html" } });
            }
            const file =
                pathname === "/index_bg.wasm" ? Bun.file(native) : Bun.file(join(out, pathname));
            if (!(await file.exists())) return new Response(null, { status: 404 });
            return new Response(file);
        },
    });

    chrome = Bun.spawn(
        [
            browser(),
            "--headless=new",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-gpu",
            // A CI runner's kernel may refuse the sandbox's user namespaces; nothing here is
            // a page from outside the machine.
            ...(process.env.CI === "true" ? ["--no-sandbox"] : []),
            `--user-data-dir=${join(out, "profile")}`,
            `http://127.0.0.1:${server.port}/`,
        ],
        { stdout: "ignore", stderr: "ignore" },
    );
    await done;
}, 120_000);

afterAll(() => {
    chrome?.kill();
    void server?.stop(true);
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
});

const seen = (name: string): Seen | undefined => results.find((result) => result.name === name);

describe("WasmEngine in a browser", () => {
    test("the default worker script runs the engine: a record, a live event and a query", () => {
        expect(seen("worker, in memory")).toEqual({
            name: "worker, in memory",
            ok: true,
            value: { action: "CREATE", names: ["Ada"], sum: 2 },
        });
    });

    test("an IndexedDB store keeps its data when the engine opens it again", () => {
        expect(seen("worker, in IndexedDB")).toEqual({
            name: "worker, in IndexedDB",
            ok: true,
            value: ["Grace"],
        });
    });

    test("the engine runs in the page's own thread too", () => {
        expect(seen("local, in memory")).toEqual({
            name: "local, in memory",
            ok: true,
            value: "local",
        });
    });
});

/**
 * `bun run v3:runtime:chromium`: the program of `packages/tests/surrealdb/runtime/program.ts` in
 * headless Chromium (`v3/GOAL.md`, check 11). It starts a server of its own, bundles
 * `runtime/browser.ts` from the built `surrealdb` as an application's bundler would, serves the
 * page on another local port, so that the page's origin is not the server's, opens it in a
 * headless browser, prints each line the page posts back, and exits 1 when a check failed or
 * the page did not finish within two minutes.
 *
 * The browser is `CHROME_BIN`, or the first Chromium, Chrome or Edge found. Build the SDK first.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Line } from "../packages/tests/surrealdb/runtime/program.ts";
import { format } from "../packages/tests/surrealdb/runtime/program.ts";
import { builtSdk, startServer, tests } from "./v3-runtime.ts";

/** The browser to run: `CHROME_BIN`, or the first one found. */
export const findBrowser = (named: string | undefined): string | undefined => {
    if (named !== undefined) return named;
    const candidates = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ...["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].flatMap(
            (name) => Bun.which(name) ?? [],
        ),
    ];
    return candidates.find((path) => existsSync(path));
};

/** The page, with the server's addresses in its query. */
export const pageUrl = (port: number, server: { ws: string; http: string }): string =>
    `http://127.0.0.1:${port}/?${new URLSearchParams({ ws: server.ws, http: server.http })}`;

if (import.meta.main) {
    const browser = findBrowser(process.env.CHROME_BIN);
    if (browser === undefined) {
        console.error("v3:runtime  no browser found: set CHROME_BIN to a Chromium, Chrome or Edge");
        process.exit(2);
    }
    const out = mkdtempSync(join(tmpdir(), "surrealdb-runtime-"));
    const bundle = await Bun.build({
        entrypoints: [join(tests, "runtime/browser.ts")],
        outdir: out,
        naming: "page.js",
        target: "browser",
        format: "esm",
        plugins: [builtSdk],
    });
    if (!bundle.success) {
        console.error(bundle.logs);
        process.exit(1);
    }

    const server = await startServer();
    const html = '<!doctype html><script type="module" src="/page.js"></script>';
    let finish: (outcome: { passed: boolean; detail: string }) => void = () => {};
    const finished = new Promise<{ passed: boolean; detail: string }>((resolve) => {
        finish = resolve;
    });
    const page = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (request) => {
            const { pathname } = new URL(request.url);
            if (pathname === "/line") {
                const line: Line = await request.json();
                console.log(format(line));
                return new Response(null, { status: 204 });
            }
            if (pathname === "/done") {
                finish(await request.json());
                return new Response(null, { status: 204 });
            }
            if (pathname === "/") {
                return new Response(html, { headers: { "Content-Type": "text/html" } });
            }
            if (pathname === "/page.js") return new Response(Bun.file(join(out, "page.js")));
            return new Response(null, { status: 404 });
        },
    });
    const version = Bun.spawnSync([browser, "--version"]).stdout.toString().trim();
    console.log(`v3:runtime  chromium, against ${server.version} at ${server.http}`);
    console.log(`v3:runtime  ${version || browser}, headless, page at port ${page.port}`);
    const chrome = Bun.spawn(
        [
            browser,
            "--headless=new",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-gpu",
            // A CI runner's kernel may refuse the sandbox's user namespaces; nothing here is
            // a page from outside the machine.
            ...(process.env.CI === "true" ? ["--no-sandbox"] : []),
            `--user-data-dir=${join(out, "profile")}`,
            pageUrl(page.port ?? 0, server),
        ],
        { stdout: "ignore", stderr: "ignore" },
    );
    const outcome = await Promise.race([finished, Bun.sleep(120_000).then(() => undefined)]);
    chrome.kill();
    await chrome.exited;
    await page.stop(true);
    await server.stop();
    rmSync(out, { recursive: true, force: true });
    if (outcome === undefined) {
        console.log("v3:runtime  FAIL  the page did not finish within two minutes");
        process.exit(1);
    }
    console.log(outcome.passed ? "every check passed" : `a check failed: ${outcome.detail}`);
    if (outcome.passed) console.log(`v3:runtime  ${outcome.detail}`);
    process.exit(outcome.passed ? 0 : 1);
}

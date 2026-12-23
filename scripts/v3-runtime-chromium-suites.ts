/**
 * `bun run v3:runtime:chromium:suites`: the unit and fault suites of check 6 of `v3/GOAL.md` in
 * headless Chromium, for check 11, as far as a page can run them. Each test file is bundled for
 * the browser, unchanged, as the runtime program is bundled: `bun:test` is the adapter of
 * `packages/tests/surrealdb/runtime/suites/bun-test.ts`, whose vitest is the page's runner of
 * `browser-runner.ts`, with vitest's own `expect` (`@vitest/expect`, `@vitest/spy` and chai at the
 * versions pinned here, installed into a temporary folder, never into the workspace). A file
 * that imports a module of Node (`node:fs`, `node:child_process`, …) or uses the global `Bun` or
 * `process` needs what a page has not: it is not run, and the reason is printed. The page runs
 * the files one by one, posts each test's outcome, and the script prints the counts.
 *
 * - `unit` (the default): the files of `bun run v3:unit`, unit and fault.
 * - `integration`: the files of `integration/`, against a server this script starts
 *   (`SURREAL_EXECUTABLE_PATH` or the `surreal` on the path) and stops. A page cannot start a
 *   process, so each bundle replaces the harness's host, `integration/harness-host.ts`, with
 *   `runtime/suites/harness-host-page.ts`, which reads the server's addresses from the page's
 *   query, cross-origin as in `v3:runtime:chromium`. The targets ` over ws` and ` over http` run;
 *   ` over node` and ` over wasm` are skipped with their reason: the Node engine runs under Bun
 *   and Node, and a page's engine is checked by `v3:runtime:wasm-browser`.
 *
 * For the complete Linux integration run, set SURREAL_CHROMIUM_HTTP2=1. This uses
 * Node 22.19+, openssl and certutil (libnss3-tools) for an isolated temporary trust
 * store and an HTTP/2 front end for stream uploads. Without the opt-in, these cases
 * carry their own explicit unavailable reason. The direct HTTP/1.1 checks always run.
 * A failure recorded in `chromium-findings.ts` for a file of the set must still fail, and any
 * other failure fails the run. The browser is `CHROME_BIN`, or the first Chromium, Chrome or Edge
 * found. Needs the network once, to install the three packages.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { BunPlugin } from "bun";
import type { Outcome } from "../packages/tests/surrealdb/runtime/suites/browser-runner.ts";
import { bunOnlyTests } from "../packages/tests/surrealdb/runtime/suites/bun-only.ts";
import { chromiumFindings } from "../packages/tests/surrealdb/runtime/suites/chromium-findings.ts";
import { vectorText } from "../packages/tests/surrealdb/runtime/suites/fixtures.ts";
import { expectedOmissions, omissionChanges } from "./v3-browser-scope.ts";
import { freePort, startServer, tests } from "./v3-runtime.ts";
import { findBrowser, pageUrl } from "./v3-runtime-chromium.ts";
import { stopChild, uploadRelay } from "./v3-upload.ts";

/** The runner's parts, at the version of the runner of `v3:runtime:node:suites`. */
export const packages = ["@vitest/expect@4.1.10", "@vitest/spy@4.1.10", "chai@6.3.0"] as const;

const suites = join(tests, "runtime/suites");

/** Why a file cannot run in a page, read from its text, or `undefined` when it may. */
export const needsOf = (text: string): string | undefined => {
    const node = /from "(node:[\w/]+)"/.exec(text)?.[1];
    if (node !== undefined) return `imports ${node}`;
    if (/\bBun\.\w/.test(text)) return "uses the global Bun";
    // Node's `global` is read as `global.name`: the word alone is English, as in "the global
    // `WebSocket`" or a test named "global headers".
    const global = /\b(Buffer|setImmediate)\b(?!["'`])|\b(global)\.\w/.exec(text);
    const name = global?.[1] ?? global?.[2];
    if (name !== undefined) return `uses Node's ${name}`;
    if (/\bprocess\.(env|argv|pid|exit|cwd|platform|execPath)\b/.test(text)) {
        return "uses Node's process";
    }
    return undefined;
};

/**
 * What the page's outcomes say against the recorded findings: the failures that are findings,
 * the findings that did not fail (the list must be brought up to date), and the failures that
 * are neither. The run passes only when the last two are empty.
 */
export const judge = (
    outcomes: ReadonlyArray<{ readonly key: string; readonly state: Outcome["state"] }>,
    findings: ReadonlyMap<string, string>,
): {
    readonly recorded: ReadonlyArray<string>;
    readonly stale: ReadonlyArray<string>;
    readonly unexpected: ReadonlyArray<string>;
} => {
    const failed = outcomes.filter((each) => each.state === "failed").map((each) => each.key);
    const recorded = failed.filter((key) => findings.has(key));
    return {
        recorded,
        stale: [...findings.keys()].filter((key) => !recorded.includes(key)),
        unexpected: failed.filter((key) => !findings.has(key)),
    };
};

const filesUnder = (folder: string): ReadonlyArray<string> =>
    readdirSync(folder).flatMap((name) => {
        const path = join(folder, name);
        return statSync(path).isDirectory() ? filesUnder(path) : [path];
    });

/** The folders of each set, under `packages/tests/surrealdb`. */
export const sets = { unit: ["unit", "fault"], integration: ["integration"] } as const;

/** The findings of the files of a set: the others are another set's, and judged there. */
export const findingsOf = (
    folders: ReadonlyArray<string>,
    findings: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> =>
    new Map(
        [...findings].filter(([key]) => folders.some((folder) => key.startsWith(`${folder}/`))),
    );

async function runSuites(set: keyof typeof sets, browser: string, cleanup: AsyncDisposableStack) {
    const folders = sets[set];
    const findings = findingsOf(folders, chromiumFindings);
    const out = mkdtempSync(join(tmpdir(), "surrealdb-suites-"));
    cleanup.defer(() => rmSync(out, { recursive: true, force: true, maxRetries: 5 }));
    writeFileSync(join(out, "package.json"), '{ "name": "suites-page", "private": true }');
    const added = spawnSync("bun", ["add", "--no-save", ...packages], {
        cwd: out,
        stdio: "pipe",
        timeout: 120_000,
        killSignal: "SIGKILL",
    });
    if (added.status !== 0) throw added.error ?? new Error(added.stderr.toString());
    const parts = join(out, "node_modules");
    // Read the same pinned, unmodified YAML as Bun and Node, once on the host.
    writeFileSync(
        join(out, "vectors.ts"),
        `const data=${JSON.stringify({ "cbor.yaml": vectorText("cbor.yaml"), "cbor2.yaml": vectorText("cbor2.yaml") })};export const vectorText=file=>data[file];`,
    );
    writeFileSync(
        join(out, "inspect.ts"),
        'import { util } from "chai"; export const inspect = util.inspect;',
    );
    const reached = new Set<string>();
    const plugin: BunPlugin = {
        name: "the page's runner",
        setup: (build) => {
            build.onResolve({ filter: /\/runtime\/suites\/fixtures\.ts$/ }, () => ({
                path: join(out, "vectors.ts"),
            }));
            build.onResolve({ filter: /\/runtime\/suites\/inspect\.ts$/ }, () => ({
                path: join(out, "inspect.ts"),
            }));
            build.onResolve({ filter: /^bun:test$/ }, () => ({
                path: join(suites, "bun-test.ts"),
            }));
            build.onResolve({ filter: /^vitest$/ }, () => ({
                path: join(suites, "browser-runner.ts"),
            }));
            // The integration harness's host: the server the runner started, and no engine.
            build.onResolve({ filter: /\/harness-host\.ts$/ }, () => ({
                path: join(suites, "harness-host-page.ts"),
            }));
            build.onResolve({ filter: /^(@vitest\/(expect|spy)|chai)$/ }, ({ path }) => ({
                path: join(parts, path, path === "chai" ? "index.js" : "dist/index.js"),
            }));
            // A module of Node reached through an import the file's own text does not show: noted,
            // and the file is not run.
            build.onResolve({ filter: /^(node:|bun$)/ }, ({ path }) => {
                reached.add(path);
                return { path, namespace: "node-module" };
            });
            build.onLoad({ filter: /.*/, namespace: "node-module" }, () => ({
                contents: "export {};",
                loader: "js",
            }));
        },
    };

    const files = folders
        .flatMap((folder) => filesUnder(join(tests, folder)))
        .filter((path) => path.endsWith(".test.ts"))
        .sort();
    const bundled: Array<{
        readonly file: string;
        readonly bundle: string;
        readonly skip: Readonly<Record<string, string>>;
    }> = [];
    const notRun: Array<{ readonly file: string; readonly reason: string }> = [];
    for (const [index, path] of files.entries()) {
        const file = relative(tests, path);
        const reason = needsOf(readFileSync(path, "utf8"));
        if (reason !== undefined) {
            notRun.push({ file, reason });
            continue;
        }
        reached.clear();
        const entry = join(out, `entry-${index}.ts`);
        writeFileSync(
            entry,
            `import ${JSON.stringify(path)};\nexport { run } from ${JSON.stringify(join(suites, "browser-runner.ts"))};\n`,
        );
        const result = await Bun.build({
            entrypoints: [entry],
            outdir: out,
            naming: `file-${index}.js`,
            target: "browser",
            format: "esm",
            plugins: [plugin],
        }).catch((error: unknown) => ({
            success: false as const,
            logs: error instanceof AggregateError ? error.errors.map(String) : [String(error)],
        }));
        if (reached.size > 0) {
            notRun.push({ file, reason: `reaches ${[...reached].join(", ")}` });
            continue;
        }
        if (!result.success) {
            notRun.push({ file, reason: `does not bundle: ${result.logs.map(String).join(" ")}` });
            continue;
        }
        const built = readFileSync(join(out, `file-${index}.js`), "utf8");
        const needs = /\bBun\.\w/.test(built) ? "reaches the global Bun" : undefined;
        if (needs !== undefined) {
            notRun.push({ file, reason: needs });
            continue;
        }
        // The tests of this file left to Bun, by their titles in the page.
        const skip = Object.fromEntries(
            [...bunOnlyTests]
                .filter(([key]) => key.startsWith(`${file} > `))
                .map(([key, reason]) => [key.slice(file.length + 3), `Bun only: ${reason}`]),
        );
        bundled.push({ file, bundle: `file-${index}.js`, skip });
    }

    const html = '<!doctype html><script type="module" src="/page.js"></script>';
    const page = `
const files = ${JSON.stringify(bundled)};
for (const { file, bundle, skip } of files) {
    let outcomes;
    try {
        const module = await import("/" + bundle);
        outcomes = await module.run(skip);
    } catch (error) {
        outcomes = [{ name: "(loading the file)", state: "failed", error: String(error) }];
    }
    await fetch("/file", { method: "POST", body: JSON.stringify({ file, outcomes }) });
}
await fetch("/done", { method: "POST" });
`;
    writeFileSync(join(out, "page.js"), page);
    let finish: () => void = () => {};
    const finished = new Promise<void>((resolve) => {
        finish = resolve;
    });
    const results: Array<{ readonly file: string; readonly outcomes: ReadonlyArray<Outcome> }> = [];
    let opening = true;
    const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (request) => {
            const { pathname } = new URL(request.url);
            if (pathname === "/file") {
                const result: { file: string; outcomes: ReadonlyArray<Outcome> } =
                    await request.json();
                results.push(result);
                const failed = result.outcomes.filter(
                    (each) =>
                        each.state === "failed" && !findings.has(`${result.file} > ${each.name}`),
                );
                console.log(
                    `${failed.length === 0 ? "pass" : "FAIL"}  ${result.file}  ${result.outcomes.length} tests`,
                );
                for (const each of failed) console.log(`      FAIL  ${each.name}: ${each.error}`);
                return new Response(null, { status: 204 });
            }
            if (pathname === "/done") {
                finish();
                return new Response(null, { status: 204 });
            }
            if (pathname === "/") {
                opening = false;
                return new Response(html, { headers: { "Content-Type": "text/html" } });
            }
            if (/^\/(page|file-\d+)\.js$/.test(pathname)) {
                return new Response(Bun.file(join(out, pathname.slice(1))), {
                    headers: { "Content-Type": "text/javascript" },
                });
            }
            return new Response(null, { status: 404 });
        },
    });
    cleanup.defer(() => server.stop(true));
    const surreal = set === "integration" ? await startServer() : undefined;
    if (surreal) cleanup.defer(surreal.stop);
    const address = `http://127.0.0.1:${server.port}/`;
    const uploads =
        surreal && process.env.SURREAL_CHROMIUM_HTTP2 === "1"
            ? await uploadRelay(out, surreal.http, new URL(address).origin)
            : undefined;
    if (uploads) cleanup.defer(uploads.stop);
    const url =
        surreal === undefined
            ? address
            : `${pageUrl(server.port ?? 0, surreal)}&${new URLSearchParams({ version: surreal.version, pid: String(surreal.pid), unusedPort: String(await freePort()), uploadPort: String(uploads?.port ?? "") })}`;
    if (surreal !== undefined) {
        console.log(`v3:runtime  ${set}, against ${surreal.version} at ${surreal.http}`);
    }
    const version = Bun.spawnSync([browser, "--version"], {
        timeout: 10_000,
        killSignal: "SIGKILL",
    })
        .stdout.toString()
        .trim();
    console.log(`v3:runtime  ${version || browser}, headless, ${bundled.length} files`);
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
            url,
        ],
        { stdout: "ignore", stderr: "ignore", env: { ...process.env, ...uploads?.env } },
    );
    cleanup.defer(() => stopChild(chrome));
    // A child can exit before the first page request or before posting the final report.
    const failure = Promise.withResolvers<string>();
    const startup = setTimeout(() => {
        if (opening) failure.resolve("the browser did not open the page");
    }, 30_000);
    cleanup.defer(() => clearTimeout(startup));
    const limit = setTimeout(
        () => failure.resolve("the page did not finish within ten minutes"),
        600_000,
    );
    cleanup.defer(() => clearTimeout(limit));
    const failureReason = await Promise.race([
        finished,
        failure.promise,
        chrome.exited.then((code) => `browser exited before the page finished (${code})`),
        ...(uploads ? [uploads.exited.then((code) => `upload relay exited early (${code})`)] : []),
    ]);
    const expected = expectedOmissions(set);
    const { added: unreviewed, stale: obsolete } = omissionChanges(
        expected,
        notRun.map((item) => item.file),
    );
    for (const { file, reason } of notRun)
        console.log(`not run  ${file}: ${reason} (${expected.get(file) ?? "unreviewed"})`);
    for (const file of unreviewed) console.error(`FAIL  new browser omission: ${file}`);
    for (const file of obsolete) console.error(`FAIL  stale browser omission: ${file}`);
    const outcomes = results.flatMap((each) =>
        each.outcomes.map((outcome) => ({ ...outcome, key: `${each.file} > ${outcome.name}` })),
    );
    const count = (state: Outcome["state"]) =>
        outcomes.filter((each) => each.state === state).length;
    const { recorded, stale, unexpected } = judge(outcomes, findings);
    for (const key of recorded) console.log(`finding  ${key}: ${findings.get(key)}`);
    for (const key of stale) console.log(`FAIL  recorded as a finding and did not fail: ${key}`);
    console.log(
        `v3:runtime:chromium:suites  ${set}: ${results.length} of ${files.length} files in the page: ${outcomes.length} tests, ${count("passed")} passed, ${count("failed")} failed (${recorded.length} of them recorded findings), ${count("skipped")} skipped; ${notRun.length} files not run`,
    );
    if (failureReason !== undefined) console.log(`v3:runtime  FAIL  ${failureReason}`);
    return failureReason === undefined &&
        unreviewed.length === 0 &&
        obsolete.length === 0 &&
        unexpected.length === 0 &&
        stale.length === 0 &&
        results.length === bundled.length
        ? 0
        : 1;
}

if (import.meta.main) {
    const set = process.argv[2] ?? "unit";
    if (set !== "unit" && set !== "integration") {
        console.error(`v3:runtime:chromium:suites  unknown set ${set}: unit or integration`);
        process.exit(2);
    }
    const browser = findBrowser(process.env.CHROME_BIN);
    if (browser === undefined) {
        console.error("v3:runtime  no browser found: set CHROME_BIN to a Chromium, Chrome or Edge");
        process.exit(2);
    }
    // Register each resource at acquisition. All earlier disposers run even if a later one fails.
    const cleanup = new AsyncDisposableStack();
    let status: number;
    try {
        status = await runSuites(set, browser, cleanup);
    } finally {
        await cleanup.disposeAsync();
    }
    process.exit(status);
}

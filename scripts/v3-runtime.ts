/**
 * `bun run v3:runtime:<runtime>`: the runtime check of `v3/GOAL.md`, check 11. It starts a
 * SurrealDB server of its own, in memory, on a free local port, with a root user and no
 * unauthenticated access, runs `packages/tests/surrealdb/runtime/program.ts` against the built
 * `surrealdb` under one runtime, prints what the program printed, stops the server, and exits
 * with the program's outcome.
 *
 * - `node`: the `node` on the path runs `runtime/cli.ts` as it is, stripping its types. Check 11
 *   asks for Node 22.19: `fnm exec --using=22.19.0 -- bun run v3:runtime:node`. The version used
 *   is printed, and a run under another version says so.
 * - `bun`: this Bun runs a bundle of `runtime/cli.ts` whose `surrealdb` is the built package:
 *   run as it is, Bun would read the workspace's `tsconfig.json` paths and take the source.
 * - `deno`: the `deno` on the path runs `runtime/cli.ts`, with every permission.
 *
 * The server is `SURREAL_EXECUTABLE_PATH`, or `surreal` on the path. Build the SDK first:
 * `bun run build:sdk`.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { BunPlugin } from "bun";

const root = resolve(import.meta.dir, "..");
export const tests = join(root, "packages/tests/surrealdb");

/** The built SDK's entries. */
export const sdkDist = join(root, "packages/sdk/dist");

/**
 * The file of the built SDK that an import of `@surrealdb/effect` or `@surrealdb/effect/<entry>` names, or
 * `undefined` for another import. Bun reads the workspace's `tsconfig.json`, whose paths name
 * the SDK's source, so a program Bun runs or bundles takes the built entries only through this.
 */
export const builtEntryOf = (specifier: string): string | undefined => {
    const match = /^@surrealdb\/effect(?:\/(\w+))?$/.exec(specifier);
    if (match === null) return undefined;
    return join(sdkDist, `${match[1] ?? "index"}.mjs`);
};

/** The Bun plugin that resolves `surrealdb` and its entries to the built SDK. */
export const builtSdk: BunPlugin = {
    name: "the built surrealdb",
    setup: (build) => {
        build.onResolve({ filter: /^@surrealdb\/effect(\/\w+)?$/ }, ({ path }) => {
            const file = builtEntryOf(path);
            if (file === undefined || !existsSync(file)) {
                throw new Error(`${path} is not built: run \`bun run build:sdk\` first`);
            }
            return { path: file };
        });
    },
};

export const runtimes = ["node", "bun", "deno"] as const;
export type Runtime = (typeof runtimes)[number];
export const isRuntime = (name: string | undefined): name is Runtime =>
    runtimes.some((runtime) => runtime === name);

/** The command that runs the program's command-line entry under a runtime. */
export const commandOf = (runtime: Runtime, bun: string): ReadonlyArray<string> => {
    const entry = join(tests, "runtime/cli.ts");
    switch (runtime) {
        case "node":
            return ["node", entry];
        case "bun":
            // Bun runs the bundle `bundleForBun` makes of the entry, with the built SDK in it.
            return [bun, entry];
        case "deno":
            return ["deno", "run", "--allow-all", entry];
    }
};

/** A free port on the loopback interface. */
export const freePort = (): Promise<number> =>
    new Promise((done, failed) => {
        const probe = createServer();
        probe.once("error", failed);
        probe.listen(0, "127.0.0.1", () => {
            const address = probe.address();
            const port = typeof address === "object" && address !== null ? address.port : 0;
            probe.close(() => done(port));
        });
    });

/** A server of its own, started and answering, with a way to stop it. */
export const startServer = async (extra: ReadonlyArray<string> = []) => {
    const executable = process.env.SURREAL_EXECUTABLE_PATH ?? Bun.which("surreal");
    if (executable === null || !existsSync(executable)) {
        throw new Error("no surreal: put it on the path or set SURREAL_EXECUTABLE_PATH");
    }
    const port = await freePort();
    const server = Bun.spawn(
        [
            executable,
            "start",
            "--user",
            "root",
            "--pass",
            "root",
            "--bind",
            `127.0.0.1:${port}`,
            ...extra,
            "memory",
        ],
        { stdout: "ignore", stderr: "pipe" },
    );
    const http = `http://127.0.0.1:${port}`;
    for (let attempt = 0; ; attempt++) {
        const healthy = await fetch(`${http}/health`).then(
            (response) => response.ok,
            () => false,
        );
        if (healthy) break;
        if (attempt === 100 || server.exitCode !== null) {
            server.kill();
            throw new Error(
                `the server did not start: ${await new Response(server.stderr).text()}`,
            );
        }
        await Bun.sleep(100);
    }
    const version = Bun.spawnSync([executable, "version"]).stdout.toString().trim();
    return {
        http,
        ws: `ws://127.0.0.1:${port}`,
        version,
        pid: server.pid,
        stop: async () => {
            server.kill();
            await server.exited;
        },
    };
};

if (import.meta.main) {
    const runtime = process.argv[2];
    if (!isRuntime(runtime)) {
        console.error(`v3:runtime  name a runtime: ${runtimes.join(", ")}`);
        process.exit(2);
    }
    const server = await startServer();
    console.log(`v3:runtime  ${runtime}, against ${server.version} at ${server.http}`);
    if (runtime === "node") {
        const node = Bun.spawnSync(["node", "--version"]).stdout.toString().trim();
        console.log(`v3:runtime  node ${node}`);
        if (!node.startsWith("v22.19.")) {
            console.log(`v3:runtime  check 11 asks for Node 22.19; this run is under Node ${node}`);
        }
    }
    if (runtime === "deno") {
        const deno = Bun.spawnSync(["deno", "--version"]).stdout.toString().split("\n")[0];
        console.log(`v3:runtime  ${deno}`);
    }
    let code = 1;
    let bundled: string | undefined;
    try {
        let command = commandOf(runtime, process.execPath);
        if (runtime === "bun") {
            bundled = mkdtempSync(join(tmpdir(), "surrealdb-runtime-bun-"));
            const bundle = await Bun.build({
                entrypoints: [join(tests, "runtime/cli.ts")],
                outdir: bundled,
                naming: "cli.js",
                target: "bun",
                format: "esm",
                plugins: [builtSdk],
            });
            if (!bundle.success)
                throw new AggregateError(bundle.logs, "the program did not bundle");
            command = [process.execPath, join(bundled, "cli.js")];
        }
        const program = Bun.spawn([...command], {
            cwd: tests,
            env: {
                ...process.env,
                SURREAL_RUNTIME_WS: server.ws,
                SURREAL_RUNTIME_HTTP: server.http,
            },
            stdout: "inherit",
            stderr: "inherit",
        });
        const finished = await Promise.race([
            program.exited,
            Bun.sleep(120_000).then(() => undefined),
        ]);
        if (finished === undefined) {
            program.kill();
            console.log("v3:runtime  FAIL  the program did not finish within two minutes");
        } else code = finished;
    } finally {
        await server.stop();
        if (bundled !== undefined) rmSync(bundled, { recursive: true, force: true });
    }
    process.exit(code);
}

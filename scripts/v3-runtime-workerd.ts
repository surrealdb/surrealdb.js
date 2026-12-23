/**
 * `bun run v3:runtime:workerd`: the smoke test under Cloudflare's `workerd` (`v3/GOAL.md`,
 * check 11). It starts a server of its own, bundles `packages/tests/surrealdb/runtime/workerd.ts`
 * from the built `surrealdb` as a Worker's module, serves it with `workerd` at a pinned version,
 * run through `bunx` so that no package depends on it, and sends the Worker one request that
 * runs the program inside it. It prints the report and exits 1 when a check failed.
 *
 * The Worker reaches the local server through a network service that allows local addresses;
 * nothing else is configured. Build the SDK first. The first run downloads `workerd`.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtSdk, freePort, startServer, tests } from "./v3-runtime.ts";

/** The version of `workerd` the smoke test runs. */
export const workerdVersion = "1.20261128.1";

/** The Worker's compatibility date: the version's own date. */
export const compatibilityDate = "2026-11-28";

/** The `workerd` configuration: one Worker on a local port, with local network access. */
export const workerdConfig = (
    port: number,
): string => `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .worker),
    (name = "local", network = (allow = ["public", "private", "local"])),
  ],
  sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "main")],
);

const worker :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "worker.js")],
  compatibilityDate = "${compatibilityDate}",
  globalOutbound = "local",
);
`;

if (import.meta.main) {
    const out = mkdtempSync(join(tmpdir(), "surrealdb-workerd-"));
    const bundle = await Bun.build({
        entrypoints: [join(tests, "runtime/workerd.ts")],
        outdir: out,
        naming: "worker.js",
        target: "browser",
        format: "esm",
        plugins: [builtSdk],
    });
    if (!bundle.success) {
        console.error(bundle.logs);
        process.exit(1);
    }
    const port = await freePort();
    writeFileSync(join(out, "config.capnp"), workerdConfig(port));

    const server = await startServer();
    console.log(
        `v3:runtime  workerd ${workerdVersion}, against ${server.version} at ${server.http}`,
    );
    const workerd = Bun.spawn(
        ["bunx", `workerd@${workerdVersion}`, "serve", join(out, "config.capnp")],
        { cwd: out, stdout: "inherit", stderr: "inherit" },
    );
    let code = 1;
    try {
        const address = `http://127.0.0.1:${port}/`;
        let ready = false;
        for (let attempt = 0; attempt < 600 && workerd.exitCode === null; attempt++) {
            ready = await fetch(address).then(
                () => true,
                () => false,
            );
            if (ready) break;
            await Bun.sleep(200);
        }
        if (!ready) console.log("v3:runtime  FAIL  workerd did not start");
        else {
            const query = new URLSearchParams({ ws: server.ws, http: server.http });
            const response = await fetch(`${address}?${query}`, {
                signal: AbortSignal.timeout(120_000),
            });
            process.stdout.write(await response.text());
            code = response.status === 200 ? 0 : 1;
            console.log(code === 0 ? "every check passed" : `a check failed: ${response.status}`);
        }
    } finally {
        workerd.kill();
        await workerd.exited;
        await server.stop();
        rmSync(out, { recursive: true, force: true });
    }
    process.exit(code);
}

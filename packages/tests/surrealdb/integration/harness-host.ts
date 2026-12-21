/**
 * What the integration harness needs of the process it runs in: the server of the remote targets,
 * started by `Bun.spawn` once for the process and stopped after each file, the embedded engines,
 * the version of the server binary, and an id of the run for the names of its databases.
 *
 * Under Bun and Node this module is the harness's. A page cannot start a process: the bundle of
 * `bun run v3:runtime:chromium:suites` replaces this module with `runtime/suites/harness-host-page.ts`,
 * which gives the server the runner started and no engine, and types each name it exports by
 * its namesake here.
 */
import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HttpUrl, Transport, WebSocketUrl } from "@surrealdb/effect";
import { NodeEngine } from "@surrealdb/node";
import { WasmEngine } from "@surrealdb/wasm";
import type { Subprocess } from "bun";
import getPort from "get-port";
import { serverStartLimit } from "./limits.ts";

export interface Server {
    readonly ws: WebSocketUrl;
    readonly http: HttpUrl;
    readonly version: string;
    /** The process id of the server, for the test that no server outlives its run. */
    readonly pid: number;
}

/** An embedded engine's layer, in memory, or why this runtime has none. */
export type Engine =
    | { readonly _tag: "Ready"; readonly layer: () => Transport.EngineTransportLayer }
    | { readonly _tag: "NotBuilt"; readonly reason: string };

/** The engines of this runtime. */
export const engines: { readonly node: Engine; readonly wasm: Engine } = {
    node: { _tag: "Ready", layer: () => NodeEngine.layer({ storage: "memory" }) },
    wasm: { _tag: "Ready", layer: () => WasmEngine.layerLocal({ storage: "memory" }) },
};

/** The id of this run, in the name of each test's database. */
export const runId: string = String(process.pid);

const executable = process.env.SURREAL_EXECUTABLE_PATH ?? "surreal";

/** What `surreal version` prints, for the version gates of `server-version.ts`. */
export const versionText = (): string => Bun.spawnSync([executable, "version"]).stdout.toString();

/**
 * The one server of this process. Bun runs every test file of a run in one process, loads this
 * module once, and fires neither `exit` nor `beforeExit` there; so a hook this module registers
 * as it loads belongs to the first file alone, and the server a later file started was left
 * running. Each file that uses the server registers the stop itself, through `stopAfterFile`.
 */
let running:
    | { readonly process: Subprocess; readonly folder: string; readonly server: Server }
    | undefined;

/** Stops the server, if one runs. Synchronous, so that a signal's handler can run it. */
const stop = (): void => {
    const current = running;
    running = undefined;
    if (current === undefined) return;
    current.process.kill("SIGKILL");
    rmSync(current.folder, { recursive: true, force: true });
};

/**
 * The finalizer of the server, for the file being loaded: it runs once the file's tests end,
 * whether they passed or failed, and a signal that interrupts the run stops the server before
 * the signal's own ending is restored. Call it as the file loads, never inside a test.
 */
export const stopAfterFile = (): void => {
    afterAll(stop);
    if (interruptible) return;
    interruptible = true;
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
        process.once(signal, () => {
            stop();
            process.kill(process.pid, signal);
        });
    }
};
let interruptible = false;

/** Starts `surreal` on a free port, in memory, with `flags`, once for the process, and waits for it to answer. */
export const server = async (flags: ReadonlyArray<string> = []): Promise<Server> => {
    if (running !== undefined) return running.server;
    const port = await getPort();
    const folder = mkdtempSync(join(tmpdir(), "surreal-next-"));
    const child = Bun.spawn(
        [
            executable,
            "start",
            "--user",
            "root",
            "--pass",
            "root",
            "--bind",
            `127.0.0.1:${port}`,
            // An experimental capability a test uses, where the version needs it enabled.
            ...flags,
            "memory",
        ],
        { cwd: folder, stdout: "ignore", stderr: "ignore" },
    );
    const ws: WebSocketUrl = `ws://127.0.0.1:${port}/rpc`;
    const http: HttpUrl = `http://127.0.0.1:${port}/rpc`;
    // Held at once, so that an interruption while it starts stops it too.
    running = { process: child, folder, server: { ws, http, version: "", pid: child.pid } };
    const deadline = Date.now() + serverStartLimit;
    while (Date.now() < deadline) {
        const answer = await fetch(`http://127.0.0.1:${port}/version`).catch(() => undefined);
        if (answer?.ok) {
            const server: Server = { ws, http, version: await answer.text(), pid: child.pid };
            running = { process: child, folder, server };
            return server;
        }
        await Bun.sleep(100);
    }
    stop();
    throw new Error(`surreal did not answer on port ${port}`);
};

/** Whether Fetch is running in the cross-origin suites page. */
export const inPage: boolean = false;

export const unusedPort = (): Promise<number> => getPort();

/** Only a browser needs a separate HTTP/2 endpoint for request streams. */
export const uploadPort: number | undefined = undefined;

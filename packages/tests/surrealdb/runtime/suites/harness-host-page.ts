/**
 * The integration harness's host in a page: the module `bun run v3:runtime:chromium:suites` puts
 * in place of `integration/harness-host.ts` in each bundle. A page cannot start a process, so the
 * runner starts the server and gives the page its addresses, its version and its process id in
 * the page's query (`scripts/v3-runtime-chromium.ts`, `pageUrl`); the runner stops it. The
 * embedded engines are not run in a page: the Node engine runs under Bun and Node, and the
 * engine of a page is the WebAssembly one of `v3:runtime:wasm-browser`. Each name has the type
 * of its namesake in `harness-host.ts`, so that the two cannot drift apart.
 */
import type * as Host from "../../integration/harness-host.ts";

const query = new URL(location.href).searchParams;
const ws = query.get("ws") ?? "";
const http = query.get("http") ?? "";

const given: Host.Server | undefined =
    ws.startsWith("ws://") && http.startsWith("http://")
        ? {
              ws: `ws://${ws.slice(5)}/rpc`,
              http: `http://${http.slice(7)}/rpc`,
              version: query.get("version") ?? "",
              pid: Number(query.get("pid") ?? "0"),
          }
        : undefined;

export type Server = Host.Server;
export type Engine = Host.Engine;

const notInPage: Host.Engine = {
    _tag: "NotBuilt",
    reason: "an embedded engine is not run in this page: the Node engine runs under Bun and Node",
};

export const engines: typeof Host.engines = { node: notInPage, wasm: notInPage };

/** Each bundle loads its own copy of this module, so each gets an id of its own. */
export const runId: typeof Host.runId = Array.from(
    crypto.getRandomValues(new Uint8Array(6)),
    (byte) => byte.toString(16).padStart(2, "0"),
).join("");

export const versionText: typeof Host.versionText = () => given?.version ?? "";

/** The runner stops the server once the page is done. */
export const stopAfterFile: typeof Host.stopAfterFile = () => {};

export const server: typeof Host.server = async () => {
    if (given === undefined) {
        throw new Error(`the page was not given the server's addresses: ${location.search}`);
    }
    return given;
};

export const inPage: typeof Host.inPage = true;

export const unusedPort: typeof Host.unusedPort = async () => {
    const port = Number(query.get("unusedPort"));
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new Error("Expected a closed loopback port");
    return port;
};

export const uploadPort: typeof Host.uploadPort = Number(query.get("uploadPort")) || undefined;
if (
    uploadPort !== undefined &&
    (!Number.isInteger(uploadPort) || uploadPort < 1 || uploadPort > 65535)
)
    throw new Error("Invalid local upload port");

/**
 * The entry of `program.ts` for a runtime with a command line: Node, Bun and Deno. It reads the
 * server's addresses from the environment, prints a line for each check, and exits 1 when one
 * failed. Node runs this file as it is, stripping its types, with `surrealdb` resolved to the
 * built package; `scripts/v3-runtime.ts` sets the environment.
 */
import { format, runChecks } from "./program.ts";

const env = process.env;
const ws = env.SURREAL_RUNTIME_WS ?? "ws://127.0.0.1:8000";
const http = env.SURREAL_RUNTIME_HTTP ?? "http://127.0.0.1:8000";
if (!ws.startsWith("ws://") && !ws.startsWith("wss://")) throw new Error(`not a ws address: ${ws}`);
if (!http.startsWith("http://") && !http.startsWith("https://")) {
    throw new Error(`not an http address: ${http}`);
}

const passed = await runChecks(
    {
        ws: ws.startsWith("wss://") ? `wss://${ws.slice(6)}` : `ws://${ws.slice(5)}`,
        http: http.startsWith("https://") ? `https://${http.slice(8)}` : `http://${http.slice(7)}`,
        username: env.SURREAL_RUNTIME_USER ?? "root",
        password: env.SURREAL_RUNTIME_PASS ?? "root",
    },
    (line) => console.log(format(line)),
).catch((cause: unknown) => {
    console.log(`FAIL  the program stopped: ${String(cause)}`);
    return false;
});
console.log(passed ? "every check passed" : "a check failed");
process.exit(passed ? 0 : 1);

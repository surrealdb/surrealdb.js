/**
 * The entry of `program.ts` in a browser page. `scripts/v3-runtime.ts` bundles it from the built
 * `surrealdb`, serves it on a local port, and opens it in headless Chromium with the server's
 * addresses in the page's query: `?ws=ws://…&http=http://…`. The page is on another origin than
 * the server, so the HTTP transport's calls are cross-origin requests the server must allow.
 * The page posts each line to `/line` and the outcome to `/done`, on its own origin.
 */
import { type Line, runChecks } from "./program.ts";

const post = (path: string, body: unknown) =>
    fetch(path, { method: "POST", body: JSON.stringify(body) }).then(() => undefined);

const query = new URL(location.href).searchParams;
const ws = query.get("ws") ?? "";
const http = query.get("http") ?? "";

const lines: Array<Promise<void>> = [];
const report = (line: Line) => {
    lines.push(post("/line", line));
};

const run = async (): Promise<boolean> => {
    if (!ws.startsWith("ws://") || !http.startsWith("http://")) {
        throw new Error(`the page was not given the server's addresses: ${location.search}`);
    }
    return runChecks(
        {
            ws: `ws://${ws.slice(5)}`,
            http: `http://${http.slice(7)}`,
            username: query.get("user") ?? "root",
            password: query.get("pass") ?? "root",
        },
        report,
    );
};

run().then(
    async (passed) => {
        await Promise.all(lines);
        await post("/done", { passed, detail: navigator.userAgent });
    },
    async (cause: unknown) => {
        await Promise.all(lines);
        await post("/done", { passed: false, detail: `the program stopped: ${String(cause)}` });
    },
);

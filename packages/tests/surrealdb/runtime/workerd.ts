/**
 * The entry of `program.ts` in a Cloudflare Worker, for the smoke test under `workerd`.
 * `scripts/v3-runtime-workerd.ts` bundles it from the built `surrealdb` and serves it with
 * `workerd`; a request with the server's addresses in its query, `?ws=ws://…&http=http://…`,
 * runs every check inside that request and answers the report, one line for each check, with
 * the status 200 when every check passed and 500 when one failed.
 */
import { format, type Line, runChecks } from "./program.ts";

export default {
    fetch: async (request: Request): Promise<Response> => {
        const query = new URL(request.url).searchParams;
        const ws = query.get("ws") ?? "";
        const http = query.get("http") ?? "";
        if (!ws.startsWith("ws://") || !http.startsWith("http://")) {
            return new Response("the request does not give the server's addresses\n", {
                status: 400,
            });
        }
        const lines: Array<Line> = [];
        const passed = await runChecks(
            {
                ws: `ws://${ws.slice(5)}`,
                http: `http://${http.slice(7)}`,
                username: query.get("user") ?? "root",
                password: query.get("pass") ?? "root",
            },
            (line) => {
                lines.push(line);
            },
        ).catch((cause: unknown) => {
            lines.push({
                transport: "ws",
                check: "the program",
                passed: false,
                detail: `stopped: ${String(cause)}`,
            });
            return false;
        });
        const body = `${lines.map(format).join("\n")}\n`;
        return new Response(body, { status: passed ? 200 : 500 });
    },
};

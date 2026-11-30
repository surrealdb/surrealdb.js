/**
 * The tests that fail in headless Chromium and pass under Bun and Node, each with the finding
 * that explains it (`bun run v3:runtime:chromium:suites`). Each is a finding about the SDK,
 * reported and not fixed here: the run fails if one of these passes, so the list only shrinks,
 * and if any other test fails.
 */
export const chromiumFindings: ReadonlyMap<string, string> = new Map<string, string>([
    ...(["ws", "http"] as const).map(
        (target) =>
            [
                `integration/ported/query/api.test.ts > api through the endpoint over ${target} > a handler's headers arrive by api::invoke and through /api alike`,
                "a page reads only the response headers a cross-origin answer exposes: the `Access-Control-Expose-Headers` of SurrealDB 3.3.4 names only `retry-after`, `mcp-session-id` and `mcp-protocol-version`, so the handler's `x-why` reaches the page's `fetch` as absent through `/api`, where Bun and Node read it; by `api::invoke` it comes in the RPC answer and arrives",
            ] as const,
    ),
]);

/**
 * The tests that fail in headless Chromium and pass under Bun and Node, each with the finding
 * that explains it (`bun run v3:runtime:chromium:suites`). Each is a finding about the SDK,
 * reported and not fixed here: the run fails if one of these passes, so the list only shrinks,
 * and if any other test fails.
 */
// Cross-origin headers are now asserted on both routes in ported/query/api.test.ts.
// Keep the runner's stale-finding and unexpected-failure checks active.
export const chromiumFindings: ReadonlyMap<string, string> = new Map();

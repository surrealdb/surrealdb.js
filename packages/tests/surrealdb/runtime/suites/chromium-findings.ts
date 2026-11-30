/**
 * The tests that fail in headless Chromium and pass under Bun and Node, each with the finding
 * that explains it (`bun run v3:runtime:chromium:suites`). Each is a finding about the SDK,
 * reported and not fixed here: the run fails if one of these passes, so the list only shrinks,
 * and if any other test fails.
 */
export const chromiumFindings: ReadonlyMap<string, string> = new Map([
    [
        "unit/client/urls.test.ts > decision 34: address guards > an address with the right scheme that cannot be read as a URL is rejected",
        "`isWebSocketUrl` and `isHttpUrl` (`packages/sdk/src/Url.ts`) read an address with `new URL`, and Chromium's parser accepts `ws://not a host` and `http://not a host`, which Bun's and Node's refuse",
    ],
    [
        "unit/client/malformed-url.test.ts > a malformed address > layerWebSocket and layerHttp do not throw, and their layers fail",
        "the same: Chromium accepts `ws://not a host`, so the layer is built and dials it, and fails only when the network does, after the test's deadline",
    ],
]);

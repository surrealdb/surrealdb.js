/**
 * The tests that run under Bun alone, each with its reason: what they test is Bun's own, or
 * holds only under Bun. The Node run (`bun run v3:runtime:node:suites`) skips each by its file
 * and its titles, with the reason as the skip's note (`setup.ts`): a key that ends at a
 * `describe` skips every test in it, and a whole file is listed by its path alone. A reason that
 * names `Bun.<name>` is the one place a file left partly to Bun may use that name.
 * Nothing here is skipped under Bun.
 */
export const bunOnlyTests: ReadonlyMap<string, string> = new Map([
    [
        "unit/harness/judge.test.ts > judge > a body with no mark fails when it fails, with its failure",
        "reads the message that bun:test's own expect writes",
    ],
    [
        "unit/harness/judge.test.ts > judge > a marked body passes when it fails with the designated failure",
        "the designated failure is the message that bun:test's own expect writes",
    ],
    [
        "unit/transport/server.integration.ts > a written call answered after its deadline, against a server",
        "its relay between the client and the server is a WebSocket server made with `Bun.serve`; Node has no WebSocket server of its own",
    ],
    [
        "unit/machine/server.integration.ts > WebSocket protocol > connection unavailable",
        "a finding about the test: its own driver fails a dial only on `close`, and Node 22.19's `WebSocket` fires `error` and no `close` when the connection is refused; the SDK's socket ends on `error` too, and is not affected",
    ],
    [
        "unit/client/string-prefixes.test.ts > string prefixes > d",
        "a finding about the test: under Bun `toMatchObject` with a `Date` passes for any object, and `d` gives a `DateTime`, which vitest compares and finds no `Date`",
    ],
]);

/**
 * The suites of the integration harness's targets left to Bun: a `describe` whose title ends so,
 * as the harness names it, `<suite> over <target>`.
 */
export const bunOnlyTargets: ReadonlyMap<string, string> = new Map([
    [
        " over wasm",
        "the WebAssembly engine loads its binary with `fetch` of a `file:` URL, which Node's `fetch` does not implement; on Node the embedded engine is `@surrealdb/node`, the target ` over node`",
    ],
]);

export const bunOnlyFiles: ReadonlyMap<string, string> = new Map([
    [
        "unit/driver/runtime.test.ts",
        "it bundles the runtime program with `Bun.build`, Bun's own bundler, which is what it tests",
    ],
    [
        "unit/engines/wasm-frames.test.ts",
        "a finding about the SDK on Node: the worker layer's error handler (`packages/wasm/src-ts/remote.ts`) tests `event instanceof ErrorEvent`, and Node 22 has no global `ErrorEvent`, so a dying worker throws a ReferenceError outside any test",
    ],
    [
        "unit/engines/wasm.test.ts",
        "a finding about Node: the WebAssembly module loads its binary with `fetch` of a `file:` URL, which Node's `fetch` does not implement, and `WasmEngine.layerWorker` needs the Web `Worker` global, which Node has not; on Node the engine is `@surrealdb/node`",
    ],
]);

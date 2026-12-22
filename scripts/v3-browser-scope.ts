/** Reviewed host requirements for the Chromium suites. This list never selects
 * files. The runner tries each candidate first, then checks the exact omissions
 * against this inventory. A formerly ineligible file must leave the list. */
export const hostFiles = {
    integration: [
        ["client/request-timeout-sessions", "pauses and resumes the server process"],
        ["client/run-effect.node", "runs programs on the native engine"],
        ["client/streaming-denied", "starts isolated servers with deny flags"],
        ["codec/installed-engines", "installs packages and loads native addons"],
        ["harness-cleanup", "inspects child processes and filesystem cleanup"],
        ["ported/connection.node", "checks local files and native locks"],
        ["ported/engine-version", "compares the native version and manifest"],
        ["ported/protocol-restart", "restarts a server on persistent storage"],
        ["ported/query/api-http", "boots with guest and record queries disabled"],
        ["slow-start", "controls local process startup"],
    ],
    unit: [
        ["client/floor", "runs a separately installed compiler"],
        ["client/legacy-methods", "reads the frozen source using git"],
        ["client/typescript-peer", "checks package manifests on disk"],
        ["conformance/driver", "checks the installed runner source and command driver"],
        ["conformance/report", "reads pinned scenarios and starts the runner"],
        ["driver/build", "runs the package build checks"],
        ["driver/chromium-suites", "checks the browser bundler and its file inventory"],
        ["driver/defects", "reads the defects ledger"],
        ["driver/imports", "checks imports in the checkout"],
        ["driver/install", "checks installation and linking on disk"],
        ["driver/manifests", "checks package manifests on disk"],
        ["driver/migrating", "checks migration documents"],
        ["driver/node-suites", "checks host adapters and shell arguments"],
        ["driver/package-ref", "verifies release files and git references"],
        ["driver/parity-proof", "checks the parity ledger and source paths"],
        ["driver/parity", "checks the frozen tree and test inventories"],
        ["driver/rules", "checks the source rules in the checkout"],
        ["driver/runtime", "checks the host runtime launchers"],
        ["driver/size", "builds bundles and checks the size report"],
        ["driver/surrealdb-package", "reads the surrealdb package's files on disk"],
        ["engines/bundle-guard", "checks the native package build"],
        ["engines/copies", "loads temporary copies of installed packages"],
        ["engines/manifests", "compares wrapper manifests on disk"],
        ["engines/node", "loads the native engine and tests local storage"],
        ["engines/stream-trace.node", "checks traces on the real native addon"],
        ["engines/wasm", "Bun worker fixtures; the browser has its own WASM worker suite"],
        ["machine/mutants", "creates modified source trees on disk"],
        ["promise/build", "checks Bun bundles of the facade"],
        ["promise/exports", "reads the facade's entry source on disk"],
        ["values/inspect", "exercises node:util.inspect formatting"],
    ],
} as const;

export const expectedOmissions = (set: keyof typeof hostFiles): ReadonlyMap<string, string> =>
    new Map(hostFiles[set].map(([path, reason]) => [`${set}/${path}.test.ts`, reason]));

export function omissionChanges(expected: ReadonlyMap<string, string>, omitted: readonly string[]) {
    const actual = new Set(omitted);
    return {
        added: omitted.filter((file) => !expected.has(file)),
        stale: [...expected.keys()].filter((file) => !actual.has(file)),
    };
}

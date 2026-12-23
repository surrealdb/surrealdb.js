/**
 * `bun run v3:link`: a pnpm project with default settings installs `@surrealdb/effect`, the client
 * in `packages/sdk`, from a commit of this repository and imports it, from an ES module and from a
 * CommonJS file (decisions 3, 5 and 7; `v3/GOAL.md`, check 9). The `surrealdb` package, in
 * `packages/surrealdb`, names the client as `workspace:^`, which only a publish resolves, so a git
 * install of it is not checked here; it re-exports the client's `./promise` entry, which this
 * check type-checks.
 *
 * By default it installs the commit at `HEAD` from this checkout, through a `git+file:` address:
 * pnpm fetches it as it fetches a branch, runs the package's `prepare` script and builds it. With
 * `--remote` it installs the same commit from the fork on GitHub, which must have it pushed.
 * `--repo <owner/name>` names another repository on GitHub for `--remote`, as CI does with its own.
 * `--ref <commit>` picks another commit. Uncommitted changes are not installed, and are reported.
 * `--node <version>` runs pnpm, the two files and the compiler under that version of Node,
 * through `fnm exec --using=<version>`; without it, the `node` on the path is used. Check 9 is
 * `bun run v3:link --remote --ref "$(git rev-parse origin/v3-effect)" --node 22.19.0`.
 *
 * The project has nothing but its two dependencies, `@surrealdb/effect` and the application's own
 * `effect`, and the one setting pnpm requires before it runs a git dependency's build:
 * `allowBuilds`. Everything else is pnpm's default, `blockExoticSubdeps` included.
 *
 * It checks that both files load the client, that `require` gives the same class as `import`,
 * and that `@surrealdb/effect` and the application resolve one copy of `effect`. It then type-checks one
 * file for each entry, each on its own, with TypeScript 5.9, the consumer's floor of
 * decision 7, strict and with `skipLibCheck` off, so that every declaration the package ships,
 * and every package those declarations import, is read. It prints
 * the versions of Node and pnpm it used. Check 9 asks for Node 22.19; a run under another
 * version says so.
 *
 * It needs pnpm and Bun on the path, `fnm` for `--node`, and the network for the registry.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const fork = "benpsnyder/surrealdb.js";

/** The package the check installs, by its name. */
export const sdkPackage = "@surrealdb/effect";

/** The `github:` source of a repository, `owner/name`. */
export const githubSource = (repository: string): string => `github:${repository}`;

/** The address pnpm installs the SDK from, for a commit. */
export const addressOf = (source: string, commit: string): string =>
    `${source}#${commit}&path:/packages/sdk`;

/** The consumer's manifest. */
export const consumerManifest = (address: string, effect: string) => ({
    name: "surrealdb-link-check",
    private: true,
    type: "module",
    dependencies: { effect, [sdkPackage]: address },
    devDependencies: { typescript: "~5.9.0" },
});

/**
 * One file for each entry, type-checked on its own, so that what one entry's declarations bring
 * in cannot cover for what another's lack. The facade's declarations use `Symbol.asyncDispose`,
 * so the library is `esnext`.
 */
export const typesProbes = {
    "core.ts": `import { isWebSocketUrl, type SurrealQueryError } from "@surrealdb/effect";
export const address: boolean = isWebSocketUrl("wss://db.example.com");
export type Failure = SurrealQueryError;
`,
    "promise.ts": `import { SurrealClient } from "@surrealdb/effect/promise";
export const connect: typeof SurrealClient.connect = SurrealClient.connect;
`,
} as const;
export const typesConfig = (file: string) => ({
    compilerOptions: {
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        module: "nodenext",
        moduleResolution: "nodenext",
        target: "es2022",
        lib: ["esnext", "dom"],
        types: [],
    },
    files: [file],
});

/**
 * The key pnpm gives the package in `allowBuilds`. For a `github:` address pnpm fetches the
 * tarball from codeload, and the key names that tarball, as `v3/SHAPE.md` shows.
 */
export const allowBuildsKey = (address: string): string => {
    const github = /^github:([^/#]+)\/([^#]+)#([^&]+)&path:(.+)$/.exec(address);
    if (github === null) return `${sdkPackage}@${address}`;
    const [, owner, repository, commit, path] = github;
    return `${sdkPackage}@https://codeload.github.com/${owner}/${repository}/tar.gz/${commit}#path:${path}`;
};

/** The consumer's workspace file: the one setting a git dependency's build needs. */
export const consumerWorkspace = (address: string): string =>
    `allowBuilds:\n  '${allowBuildsKey(address).replaceAll("'", "''")}': true\n`;

/** What the ES module prints: one line of JSON. */
export const esmProbe = `import * as client from "@surrealdb/effect";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
const require = createRequire(import.meta.url);
const required = require("@surrealdb/effect");
const effectOfSdk = createRequire(require.resolve("@surrealdb/effect")).resolve("effect");
console.log(JSON.stringify({
    client: typeof client.SurrealQueryError === "function" && client.isWebSocketUrl("wss://db.example.com"),
    sameClass: required.SurrealQueryError === client.SurrealQueryError,
    oneEffect: realpathSync(require.resolve("effect")) === realpathSync(effectOfSdk),
}));
`;

/** What the CommonJS file prints: one line of JSON. */
export const cjsProbe = `const client = require("@surrealdb/effect");
console.log(JSON.stringify({
    client: typeof client.SurrealQueryError === "function" && client.isWebSocketUrl("wss://db.example.com"),
}));
`;

/** The checks a probe's output must pass, with what each found. */
export const judge = (
    output: string,
    expected: ReadonlyArray<string>,
): ReadonlyArray<{ readonly check: string; readonly passed: boolean }> => {
    let parsed: unknown;
    try {
        parsed = JSON.parse(output.trim().split("\n").at(-1) ?? "");
    } catch {
        parsed = undefined;
    }
    return expected.map((check) => ({
        check,
        passed:
            typeof parsed === "object" &&
            parsed !== null &&
            check in parsed &&
            Reflect.get(parsed, check) === true,
    }));
};

/** The command that runs a Node program: `node`, or `node` of one version through `fnm`. */
export const nodeCommand = (version: string | undefined): ReadonlyArray<string> =>
    version === undefined ? ["node"] : ["fnm", "exec", `--using=${version}`, "--", "node"];

/** The command that runs pnpm, under that version of Node too. */
export const pnpmCommand = (version: string | undefined): ReadonlyArray<string> =>
    version === undefined ? ["pnpm"] : ["fnm", "exec", `--using=${version}`, "--", "pnpm"];

const run = (command: ReadonlyArray<string>, cwd: string, timeout = 60_000) => {
    const result = Bun.spawnSync([...command], { cwd, timeout, stdout: "pipe", stderr: "pipe" });
    return {
        ok: result.exitCode === 0,
        out: result.stdout.toString(),
        err: result.stderr.toString(),
    };
};

if (import.meta.main) {
    const args = process.argv.slice(2);
    const at = args.indexOf("--ref");
    const ref = at >= 0 ? (args[at + 1] ?? "HEAD") : "HEAD";
    const remote = args.includes("--remote");
    const repoAt = args.indexOf("--repo");
    const repository = repoAt >= 0 ? (args[repoAt + 1] ?? fork) : fork;
    const keep = args.includes("--keep");
    const nodeAt = args.indexOf("--node");
    const nodeVersion = nodeAt >= 0 ? args[nodeAt + 1] : undefined;
    const node$ = nodeCommand(nodeVersion);
    const pnpm$ = pnpmCommand(nodeVersion);

    const commit = run(["git", "rev-parse", "--verify", `${ref}^{commit}`], root).out.trim();
    if (commit.length === 0) {
        console.error(`v3:link  ${ref} is not a commit`);
        process.exit(2);
    }
    const dirty = run(["git", "status", "--porcelain"], root).out.trim();
    if (dirty.length > 0) {
        console.error("v3:link  the checkout has uncommitted changes; they are not installed");
    }

    const node = run([...node$, "--version"], root).out.trim();
    const pnpm = run([...pnpm$, "--version"], root).out.trim();
    const effect = (await Bun.file(join(root, "package.json")).json()).devDependencies.effect;
    const source = remote ? githubSource(repository) : `git+file://${root}`;
    const address = addressOf(source, commit);

    const project = mkdtempSync(join(tmpdir(), "surrealdb-link-"));
    writeFileSync(
        join(project, "package.json"),
        `${JSON.stringify(consumerManifest(address, effect), null, 4)}\n`,
    );
    writeFileSync(join(project, "pnpm-workspace.yaml"), consumerWorkspace(address));
    writeFileSync(join(project, "esm.mjs"), esmProbe);
    writeFileSync(join(project, "cjs.cjs"), cjsProbe);
    for (const [file, source] of Object.entries(typesProbes)) {
        writeFileSync(join(project, file), source);
        writeFileSync(
            join(project, `tsconfig.${file.replace(".ts", "")}.json`),
            `${JSON.stringify(typesConfig(file), null, 4)}\n`,
        );
    }

    console.log(`v3:link  commit ${commit} from ${remote ? source : "this checkout"}`);
    console.log(`v3:link  node ${node}, pnpm ${pnpm}, effect ${effect}`);
    if (!node.startsWith("v22.19.")) {
        console.log(`v3:link  check 9 asks for Node 22.19; this run is under Node ${node}`);
    }

    const started = Date.now();
    const install = run([...pnpm$, "install", "--reporter=append-only"], project, 20 * 60_000);
    const seconds = Math.round((Date.now() - started) / 1000);
    let failed = !install.ok;
    if (failed) {
        console.error(install.out.split("\n").slice(-40).join("\n"));
        console.error(install.err);
        console.error(`v3:link  pnpm install failed after ${seconds} s`);
    } else {
        console.log(`v3:link  pnpm install, with prepare and build, took ${seconds} s`);
        const esm = run([...node$, "esm.mjs"], project);
        const cjs = run([...node$, "cjs.cjs"], project);
        for (const [name, probe, checks] of [
            ["ES module", esm, ["client", "sameClass", "oneEffect"]],
            ["CommonJS", cjs, ["client"]],
        ] as const) {
            if (!probe.ok) {
                console.error(probe.err);
                console.log(`v3:link  FAIL  ${name}: the file exited with an error`);
                failed = true;
            }
            for (const { check, passed } of judge(probe.out, checks)) {
                console.log(`v3:link  ${passed ? "pass" : "FAIL"}  ${name}: ${check}`);
                failed ||= !passed;
            }
        }
    }

    if (!failed) {
        const version = run(
            [...node$, "node_modules/typescript/bin/tsc", "--version"],
            project,
        ).out.trim();
        for (const file of Object.keys(typesProbes)) {
            const name = file.replace(".ts", "");
            const types = run(
                [...node$, "node_modules/typescript/bin/tsc", "--project", `tsconfig.${name}.json`],
                project,
                120_000,
            );
            console.log(
                `v3:link  ${types.ok ? "pass" : "FAIL"}  ${version}, strict, skipLibCheck off: the ${name === "core" ? "@surrealdb/effect" : "@surrealdb/effect/promise"} entry type-checks on its own`,
            );
            if (!types.ok) {
                console.error(types.out);
                failed = true;
            }
        }
    }

    if (keep) console.log(`v3:link  the project is kept at ${project}`);
    else rmSync(project, { recursive: true, force: true });
    if (failed) process.exit(1);
}

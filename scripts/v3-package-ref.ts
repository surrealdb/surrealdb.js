/**
 * `bun run v3:package-ref <commit> [--package sdk|node|wasm] [--tag <name>]`: a built package at the
 * root of a commit of its own, so that Bun, which cannot install a package from a subdirectory of
 * a git repository, and pnpm both install it from git with no build step. `--package sdk`, the
 * default, packs `surrealdb`. The other choices pack `@surrealdb/node` or `@surrealdb/wasm`.
 *
 * From a source archive of that commit it installs from the lockfile, builds
 * what the package needs (`build:sqon`, `build:connection`, `build:sdk`, and the selected
 * engine build), drops the manifest's scripts and development dependencies, and packs the package's
 * directory with `bun pm pack`. It then writes, in this repository's object store, a commit with
 * no parent whose tree is exactly the packed package: the contents of the tarball's `package/`
 * folder. It prints that commit.
 *
 * It refuses a manifest with an install script or a dependency that does not resolve from npm
 * (`workspace:`, `file:`, `link:` or a path). With `--tag <name>` it tags the commit locally,
 * and refuses a name that is not one of the two `refNames` gives for that package, or that is a
 * tag already, here or on `origin`: a tag never moves. It never pushes.
 *
 * Consumers that build from source keep pnpm's
 * `github:benpsnyder/surrealdb.js#<ref>&path:/packages/sdk`, which `bun run v3:link` proves.
 */
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");

/** The packages a ref can hold: each one's name, directory, builds and the prefix of its tags. */
export const packages = {
    sdk: {
        name: "@surrealdb/effect",
        directory: "packages/sdk",
        builds: ["build:sqon", "build:connection", "build:sdk"],
        prefix: "surrealdb",
    },
    node: {
        name: "@surrealdb/node",
        directory: "packages/node",
        builds: ["build:sqon", "build:connection", "build:sdk", "build:node"],
        prefix: "surrealdb-node",
    },
    wasm: {
        name: "@surrealdb/wasm",
        directory: "packages/wasm",
        builds: ["build:sqon", "build:connection", "build:sdk", "build:wasm"],
        prefix: "surrealdb-wasm",
    },
} as const;

export type PackageName = keyof typeof packages;

const isPackageName = (name: string): name is PackageName => Object.hasOwn(packages, name);

/**
 * The two names a package ref may have: `<prefix>-<version>` for a released alpha, and
 * `<prefix>-<version>-<12-hex commit>` for a commit not yet released. The prefix is `surrealdb`
 * for the SDK, `surrealdb-node` for Node and `surrealdb-wasm` for WebAssembly.
 */
export const refNames = (version: string, commit: string, pkg: PackageName = "sdk") => ({
    released: `${packages[pkg].prefix}-${version}`,
    unreleased: `${packages[pkg].prefix}-${version}-${commit.slice(0, 12)}`,
});

/** Whether a tag is one of the two names for that package, version and commit. */
export const isRefName = (
    name: string,
    version: string,
    commit: string,
    pkg: PackageName = "sdk",
): boolean => {
    if (!/^[0-9a-f]{40}$/.test(commit)) return false;
    const names = refNames(version, commit, pkg);
    return name === names.released || name === names.unreleased;
};

/** What the command line asks for, or why it cannot be read. */
export type Request =
    | {
          readonly ok: true;
          readonly ref: string;
          readonly pkg: PackageName;
          readonly tag: string | undefined;
      }
    | { readonly ok: false; readonly problem: string };

/** Reads `<commit> [--package sdk|node|wasm] [--tag <name>]`, in any order. */
export const parseArgs = (args: ReadonlyArray<string>): Request => {
    let ref: string | undefined;
    let tag: string | undefined;
    let pkg: PackageName = "sdk";
    for (let index = 0; index < args.length; index++) {
        const arg = args[index] ?? "";
        if (arg === "--tag" || arg === "--package") {
            const value = args[index + 1];
            if (value === undefined || value.startsWith("--")) {
                return { ok: false, problem: `${arg} takes a value` };
            }
            index++;
            if (arg === "--tag") {
                tag = value;
            } else if (isPackageName(value)) {
                pkg = value;
            } else {
                return {
                    ok: false,
                    problem: `unknown package: ${value} (expected sdk, node or wasm)`,
                };
            }
        } else if (arg.startsWith("--")) {
            return { ok: false, problem: `${arg} is not an option` };
        } else if (ref === undefined) {
            ref = arg;
        } else {
            return { ok: false, problem: `one commit, not ${ref} and ${arg}` };
        }
    }
    if (ref === undefined) return { ok: false, problem: "a commit is needed" };
    return { ok: true, ref, pkg, tag };
};

/** The lifecycle scripts a package manager runs when it installs a package. */
export const installScripts = [
    "preinstall",
    "install",
    "postinstall",
    "prepublish",
    "preprepare",
    "prepare",
    "postprepare",
] as const;

const notFromNpm = /^(workspace:|file:|link:|portal:|\.{0,2}\/|~\/)/;

/**
 * What is wrong with the manifest of a package ref: an install script, or a dependency of any
 * kind whose specifier does not resolve from npm. Empty when nothing is.
 */
export const manifestProblems = (manifest: unknown): ReadonlyArray<string> => {
    if (typeof manifest !== "object" || manifest === null) return ["the manifest is not an object"];
    const problems: Array<string> = [];
    const scripts: unknown = Reflect.get(manifest, "scripts");
    if (typeof scripts === "object" && scripts !== null) {
        for (const name of installScripts) {
            if (name in scripts) problems.push(`scripts.${name} runs on install`);
        }
    }
    for (const field of [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
    ]) {
        const entries: unknown = Reflect.get(manifest, field);
        if (typeof entries !== "object" || entries === null) continue;
        for (const [name, specifier] of Object.entries(entries)) {
            if (typeof specifier !== "string" || notFromNpm.test(specifier)) {
                problems.push(`${field}.${name} is ${String(specifier)}, not from npm`);
            }
        }
    }
    return problems;
};

/** The manifest packed into a ref: the package's, without its scripts and development dependencies. */
export const refManifest = (manifest: Record<string, unknown>): Record<string, unknown> => {
    const { scripts: _scripts, devDependencies: _dev, ...rest } = manifest;
    return rest;
};

/** A refusal or a failed step, after its message is printed: the script exits with its code. */
class Stop extends Error {
    constructor(readonly code: number) {
        super(`exit ${code}`);
    }
}

const run = (
    command: ReadonlyArray<string>,
    cwd: string,
    env: Record<string, string | undefined> = {},
): string => {
    const result = Bun.spawnSync([...command], {
        cwd,
        env: { ...process.env, ...env },
        stdout: "pipe",
        stderr: "pipe",
    });
    if (result.exitCode !== 0) {
        console.error(`v3:package-ref  ${command.join(" ")} failed`);
        console.error(result.stdout.toString());
        console.error(result.stderr.toString());
        throw new Stop(1);
    }
    return result.stdout.toString().trim();
};

const tagExists = (name: string): boolean => {
    const local = Bun.spawnSync(["git", "rev-parse", "-q", "--verify", `refs/tags/${name}`], {
        cwd: root,
    });
    if (local.exitCode === 0) return true;
    const remote = Bun.spawnSync(["git", "ls-remote", "--tags", "origin", `refs/tags/${name}`], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
    });
    if (remote.exitCode !== 0) {
        console.error("v3:package-ref  origin cannot be read, so the tag cannot be checked");
        throw new Stop(2);
    }
    return remote.stdout.toString().trim().length > 0;
};

if (import.meta.main) {
    const request = parseArgs(process.argv.slice(2));
    if (!request.ok) {
        console.error(`v3:package-ref  ${request.problem}`);
        console.error(
            "usage: bun run v3:package-ref <commit> [--package sdk|node|wasm] [--tag <name>]",
        );
        process.exit(2);
    }
    const { ref, pkg, tag } = request;
    const packed = packages[pkg];
    let commit: string;
    try {
        commit = run(["git", "rev-parse", "--verify", `${ref}^{commit}`], root);
    } catch (error) {
        if (error instanceof Stop) process.exit(error.code);
        throw error;
    }

    const work = mkdtempSync(join(tmpdir(), "surrealdb-package-ref-"));
    try {
        const source = join(work, "source");
        const archive = join(work, "source.tar");
        mkdirSync(source);
        run(["git", "archive", "--format=tar", "--output", archive, commit], root);
        run(["tar", "-xf", archive, "-C", source], work);
        const directory = join(source, packed.directory);
        if (pkg !== "sdk") copyFileSync(join(source, "LICENSE"), join(directory, "LICENSE"));
        const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
        const version: string = manifest.version;
        if (tag !== undefined) {
            if (!isRefName(tag, version, commit, pkg)) {
                const names = refNames(version, commit, pkg);
                console.error(
                    `v3:package-ref  ${tag} is neither ${names.released} nor ${names.unreleased}`,
                );
                throw new Stop(2);
            }
            if (tagExists(tag)) {
                console.error(`v3:package-ref  the tag ${tag} exists already; a tag never moves`);
                throw new Stop(2);
            }
        }

        run(["bun", "ci"], source);
        for (const build of packed.builds) {
            run(["bun", "run", build], source);
        }
        writeFileSync(
            join(directory, "package.json"),
            `${JSON.stringify(refManifest(manifest), null, 4)}\n`,
        );
        const tarballs = join(work, "packed");
        mkdirSync(tarballs);
        run(
            ["bun", "pm", "pack", "--ignore-scripts", "--quiet", "--destination", tarballs],
            directory,
        );
        const tarball = readdirSync(tarballs).find((file) => file.endsWith(".tgz"));
        if (tarball === undefined) {
            console.error("v3:package-ref  bun pm pack wrote no tarball");
            throw new Stop(1);
        }
        const unpacked = join(work, "unpacked");
        mkdirSync(unpacked);
        run(["tar", "-xzf", join(tarballs, tarball), "-C", unpacked], work);
        const tree = join(unpacked, "package");
        if (!readFileSync(join(tree, "LICENSE")).equals(readFileSync(join(source, "LICENSE")))) {
            console.error("v3:package-ref  the packed license differs from the source license");
            throw new Stop(1);
        }
        if (pkg === "wasm" && !existsSync(join(tree, "dist", "worker-agent.mjs"))) {
            console.error("v3:package-ref  the WASM package is missing its worker");
            throw new Stop(1);
        }
        const problems = manifestProblems(
            JSON.parse(readFileSync(join(tree, "package.json"), "utf8")),
        );
        if (problems.length > 0) {
            for (const problem of problems) console.error(`v3:package-ref  ${problem}`);
            throw new Stop(1);
        }

        const index = {
            GIT_DIR: run(["git", "rev-parse", "--absolute-git-dir"], root),
            GIT_WORK_TREE: tree,
            GIT_INDEX_FILE: join(work, "index"),
        };
        run(["git", "add", "--all", "--force", "."], tree, index);
        const treeId = run(["git", "write-tree"], tree, index);
        const message = `${packed.name} ${version}, built from ${commit}`;
        const refCommit = run(["git", "commit-tree", treeId, "-m", message], root);
        if (tag !== undefined) run(["git", "tag", tag, refCommit], root);
        console.log(`v3:package-ref  ${message}`);
        if (tag !== undefined) console.log(`v3:package-ref  tagged ${tag}`);
        console.log(refCommit);
    } catch (error) {
        if (!(error instanceof Stop)) throw error;
        process.exitCode = error.code;
    } finally {
        rmSync(work, { recursive: true, force: true });
    }
}

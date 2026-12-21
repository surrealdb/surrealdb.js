/**
 * The `prepare` script of every published package (decision 3).
 *
 * A package installed from git has no `dist`: it is not committed. pnpm, npm and Yarn prepare a
 * git dependency by installing it and running its `prepare` script. For this repository pnpm
 * finds `bun.lock` and runs `bun install` inside the package's directory, with the whole
 * repository checked out around it. Bun then runs the `prepare` script of every package of the
 * workspace at once, each in its own directory.
 *
 * So this script:
 *
 * - does nothing when the package's `dist` is present, as `v3/GOAL.md` asks;
 * - does nothing in Bun's own install of the workspace, as a developer or CI runs it, because the
 *   build there is a step of its own (`bun run build`). `SURREALDB_PREPARE=1` makes it build;
 * - otherwise takes a lock at the root of the workspace. The first package to take it builds
 *   every published package whose build is missing, in one turbo run, so the packages that run
 *   at the same moment do not build the same thing twice. The others wait for the lock, and then
 *   find their build present.
 *
 * It needs Bun, which runs it, and nothing else from outside the repository.
 */
import {
    closeSync,
    existsSync,
    linkSync,
    openSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    unlinkSync,
    writeSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";

/** The published packages: the directory under `packages/` and the package's name. */
export const publishedPackages = {
    sqon: "@surrealdb/sqon",
    connection: "@surrealdb/connection",
    sdk: "@surrealdb/effect",
    surrealdb: "surrealdb",
    node: "@surrealdb/node",
    wasm: "@surrealdb/wasm",
    memory: "@surrealdb/memory",
} as const;
export type PublishedPackage = keyof typeof publishedPackages;

const isPublished = (name: string): name is PublishedPackage => name in publishedPackages;

/**
 * Files a manifest names that its build has never made: a defect of 2.x, which this script does
 * not hide by refusing to finish. The WASM package names declarations for its worker entry.
 */
export const neverBuilt: ReadonlySet<string> = new Set(["dist/worker-agent.d.ts"]);

/**
 * The files a manifest points at under `./dist/`: its main, its types and every export, the
 * declarations included, since a build writes them last. The files in `neverBuilt` are left out.
 */
export const entryFiles = (manifest: unknown): ReadonlyArray<string> => {
    const found = new Set<string>();
    const visit = (value: unknown): void => {
        if (typeof value === "string") {
            const file = value.slice(2);
            if (value.startsWith("./dist/") && !neverBuilt.has(file)) found.add(file);
        } else if (typeof value === "object" && value !== null) {
            for (const inner of Object.values(value)) visit(inner);
        }
    };
    if (typeof manifest === "object" && manifest !== null) {
        for (const key of ["main", "module", "types", "exports"]) {
            if (key in manifest) visit(Reflect.get(manifest, key));
        }
    }
    return [...found].sort();
};

/**
 * True when a package's build is present: its `dist` holds something, and every file its
 * manifest points at exists, declarations included, but for those in `neverBuilt`. A `dist` left
 * half-written by an interrupted build is not.
 */
export const distPresent = (packageDirectory: string): boolean => {
    const dist = join(packageDirectory, "dist");
    if (!existsSync(dist) || readdirSync(dist).length === 0) return false;
    const manifest: unknown = JSON.parse(
        readFileSync(join(packageDirectory, "package.json"), "utf8"),
    );
    return entryFiles(manifest).every((file) => existsSync(join(packageDirectory, file)));
};

/** What to do. Pure, so that the tests can give it any environment. */
export type Decision = "built" | "workspace" | "build";

export const decide = (
    environment: Readonly<Record<string, string | undefined>>,
    present: boolean,
): Decision => {
    if (present) return "built";
    const agent = environment.npm_config_user_agent ?? "";
    if (agent.startsWith("bun/") && environment.SURREALDB_PREPARE !== "1") return "workspace";
    return "build";
};

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** True when the process that wrote the lock is still running. */
const alive = (pid: number): boolean => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};

const say = (text: string) => console.error(`prepare: ${text}`);

if (import.meta.main) {
    const root = resolve(import.meta.dir, "..");
    const directory = relative(join(root, "packages"), process.cwd());
    if (!isPublished(directory)) {
        say(`${process.cwd()} is not a published package of this repository`);
        process.exit(1);
    }
    const present = (name: PublishedPackage): boolean => distPresent(join(root, "packages", name));

    const decision = decide(process.env, present(directory));
    if (decision === "built") {
        say(`${publishedPackages[directory]} is built`);
        process.exit(0);
    }
    if (decision === "workspace") {
        say(
            `${publishedPackages[directory]} is not built; in this workspace run \`bun run build\``,
        );
        process.exit(0);
    }

    const lock = join(root, "node_modules", ".surrealdb-prepare.lock");
    const deadline = Date.now() + 15 * 60 * 1000;
    let held = false;
    while (!held) {
        try {
            const handle = openSync(lock, "wx");
            writeSync(handle, String(process.pid));
            closeSync(handle);
            held = true;
        } catch (error) {
            // Only a lock that is already there means waiting. Anything else is a real failure.
            if (!(error instanceof Error && "code" in error && error.code === "EEXIST"))
                throw error;
            // The holder may remove the lock between the two calls: then there is none to wait for.
            let owner = 0;
            try {
                owner = Number(readFileSync(lock, "utf8"));
            } catch (reading) {
                if (reading instanceof Error && "code" in reading && reading.code === "ENOENT")
                    continue;
                throw reading;
            }
            if (owner > 0 && !alive(owner)) {
                // Two waiters can see the same dead owner. Each moves the lock aside under a
                // name of its own, which only one can do, and looks again at what it moved: a
                // lock a live process took in the meantime is put back.
                const aside = `${lock}.${process.pid}`;
                try {
                    renameSync(lock, aside);
                } catch (moving) {
                    if (moving instanceof Error && "code" in moving && moving.code === "ENOENT")
                        continue;
                    throw moving;
                }
                const moved = Number(readFileSync(aside, "utf8"));
                if (moved > 0 && alive(moved)) {
                    try {
                        linkSync(aside, lock);
                    } catch {
                        // Another lock was taken already: the live process keeps its own.
                    }
                }
                rmSync(aside, { force: true });
                continue;
            }
            if (Date.now() > deadline) {
                say("gave up waiting for another package's build");
                process.exit(1);
            }
            sleep(500);
        }
    }

    try {
        const missing = (Object.keys(publishedPackages) as Array<PublishedPackage>) // type assertion: `Object.keys` loses the key type of the literal
            .filter((name) => !present(name));
        if (missing.length > 0) {
            say(`building ${missing.map((name) => publishedPackages[name]).join(", ")}`);
            const filters = missing.map((name) => `--filter=${publishedPackages[name]}`);
            const run = Bun.spawnSync(["bun", "x", "turbo", "build", ...filters], {
                cwd: root,
                stdio: ["ignore", "inherit", "inherit"],
            });
            if (run.exitCode !== 0) {
                say("the build failed");
                process.exit(1);
            }
        }
    } finally {
        unlinkSync(lock);
    }

    if (!present(directory)) {
        say(`${publishedPackages[directory]} is still not built`);
        process.exit(1);
    }
    say(`${publishedPackages[directory]} is built`);
}

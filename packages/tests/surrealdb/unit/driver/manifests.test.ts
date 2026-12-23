/**
 * Tests of the toolchain floors and of how the packages are wired (decisions 5 and 7). These are
 * facts about manifests and workflows, so the proof is a test that reads them.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../../../../..");
const text = (path: string): string => readFileSync(resolve(root, path), "utf8");

interface Manifest {
    readonly version?: string;
    readonly packageManager?: string;
    readonly engines?: { readonly node?: string };
    readonly dependencies?: Readonly<Record<string, string>>;
    readonly devDependencies?: Readonly<Record<string, string>>;
    readonly scripts?: Readonly<Record<string, string>>;
    readonly peerDependencies?: Readonly<Record<string, string>>;
    readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
    readonly exports?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}
// A manifest is JSON that this repository wrote. Its fields are read as optional, so the type
// assertion only names what the tests read.
const manifest = (path: string): Manifest => JSON.parse(text(path)) as Manifest;

describe("decision 7: the workspace's toolchain", () => {
    test("Bun is pinned to 1.4.5 in the manifest and in every workflow", () => {
        expect(manifest("package.json").packageManager).toBe("bun@1.4.5");
        const workflows = [...new Bun.Glob("*.yml").scanSync(resolve(root, ".github/workflows"))];
        expect(workflows.length).toBeGreaterThan(0);
        for (const workflow of workflows) {
            const pins = [
                ...text(`.github/workflows/${workflow}`).matchAll(/bun-version:\s*(\S+)/g),
            ];
            expect(pins.length).toBeGreaterThan(0);
            expect([...new Set(pins.map((pin) => pin[1]))]).toEqual(["1.4.5"]);
        }
    });

    test("type-checking uses TypeScript 7.1.0-beta, and the parser of the import check is declared", () => {
        const { devDependencies = {} } = manifest("package.json");
        expect(devDependencies["typescript-native"]).toBe("npm:typescript@7.1.0-beta");
        expect(devDependencies.typescript).toBeDefined();
    });

    test("each package that names TypeScript as a peer takes the client's range, from 5.9, as an optional peer", () => {
        // Optional, so that npm and pnpm, which install a required peer, do not install
        // TypeScript into a JavaScript project. A TypeScript project still has its version checked.
        const floor = "^5.9.0 || ^6.0.0 || ^7.0.0 || 7.1.0-beta || 7.1.1-rc";
        expect(manifest("packages/sdk/package.json").peerDependencies?.typescript).toBe(floor);
        const named: Array<string> = [];
        for (const name of ["connection", "sqon", "memory", "sdk", "surrealdb", "node", "wasm"]) {
            const { peerDependencies = {}, peerDependenciesMeta = {} } = manifest(
                `packages/${name}/package.json`,
            );
            const range = peerDependencies.typescript;
            if (range === undefined) continue;
            named.push(name);
            expect({ name, range }).toEqual({ name, range: floor });
            expect({ name, optional: peerDependenciesMeta.typescript?.optional }).toEqual({
                name,
                optional: true,
            });
        }
        expect(named).toEqual(["sqon", "memory", "sdk", "surrealdb"]);
    });

    test("each package of the port records the Node floor", () => {
        for (const name of ["connection", "sqon", "sdk", "node", "wasm"]) {
            expect(manifest(`packages/${name}/package.json`).engines?.node).toBe(">=22.19.0");
        }
    });
});

describe("decision 5: effect is a peer, never bundled", () => {
    test("the workspace pins one exact Effect, and the client asks for it as a peer", () => {
        expect(manifest("package.json").devDependencies?.effect).toBe("4.1.7");
        const sdk = manifest("packages/sdk/package.json");
        expect(sdk.peerDependencies?.effect).toBe("^4.1.7");
        expect(sdk.dependencies?.effect).toBeUndefined();
    });

    test("no package that must stay free of Effect names it", () => {
        for (const name of ["connection", "sqon"]) {
            const {
                dependencies = {},
                devDependencies = {},
                peerDependencies = {},
            } = manifest(`packages/${name}/package.json`);
            expect(
                { ...dependencies, ...devDependencies, ...peerDependencies }.effect,
            ).toBeUndefined();
        }
    });

    test("the build keeps effect out of every bundle of the client", () => {
        // The core is bundled in build.ts, every other entry in build-guard.ts. Both bundles of
        // the 3.0 client are made with effect external.
        const build = text("packages/sdk/build.ts");
        const guard = text("packages/sdk/build-guard.ts");
        for (const file of [build, guard]) {
            expect(file).toContain("const effect = /^effect(\\/|$)/;");
            expect(file.match(/external: \[effect\]/g)?.length).toBe(1);
        }
        expect(build).toContain('rolldown({ input: "./src/index.ts", external: [effect] })');
        expect(build).toContain("await bundleEntry(input,");
    });
});

describe("decision 7: a CommonJS program can load the 3.0 entries", () => {
    test("each 3.0 entry has a default condition, which require of an ES module needs", () => {
        const sdk = manifest("packages/sdk/package.json").exports ?? {};
        for (const entry of [".", "./schema", "./promise", "./testing"]) {
            expect(Object.keys(sdk[entry] ?? {})).toEqual(["types", "default"]);
        }
        const connection = manifest("packages/connection/package.json").exports ?? {};
        expect(Object.keys(connection["."] ?? {})).toEqual(["types", "default"]);
    });
});

describe("decision 2: CI checks the branch", () => {
    /** The workflow, parsed. Its shape is read only as far as the tests below need. */
    interface Workflow {
        readonly on: { readonly push: { readonly branches: ReadonlyArray<string> } };
        readonly jobs: Readonly<
            Record<
                string,
                {
                    readonly strategy?: {
                        readonly matrix?: {
                            readonly typescript?: ReadonlyArray<string>;
                            readonly surrealdb?: ReadonlyArray<string>;
                            readonly runtime?: ReadonlyArray<string>;
                        };
                    };
                    readonly if?: string;
                    readonly steps: ReadonlyArray<{
                        readonly run?: string;
                        readonly with?: Readonly<Record<string, string>>;
                    }>;
                }
            >
        >;
    }
    // A workflow is YAML that this repository wrote, so the type assertion only names what the
    // tests read.
    const check = Bun.YAML.parse(text(".github/workflows/check.yml")) as Workflow;

    test("the test job runs the 3.0 integration suite on 2.x's server versions and the latest release", () => {
        const versions = (job: string) => check.jobs[job]?.strategy?.matrix?.surrealdb;
        // The versions 2.x was tested on, and, from alpha.5, the newest stable release
        expect(versions("test")).toEqual([
            "v2.2.7",
            "v2.3.7",
            "latest-v2",
            "v3.0.0",
            "latest-v3.3",
            "v4.0.0",
            "latest",
            "nightly",
        ]);
        const steps = check.jobs.test?.steps.map((step) => step.run ?? "") ?? [];
        expect(steps.some((run) => run.trim().startsWith("bun run v3:integration "))).toBe(true);
    });
    // A step of a job with a matrix of runtimes runs once for each: `${{ matrix.runtime }}` is
    // read as each of them.
    const runs = Object.values(check.jobs).flatMap((job) =>
        job.steps.flatMap((step) => {
            const run = step.run ?? "";
            const runtimes = job.strategy?.matrix?.runtime;
            if (runtimes === undefined || !run.includes("${{ matrix.runtime }}")) return [run];
            return runtimes.map((runtime) => run.replaceAll("${{ matrix.runtime }}", runtime));
        }),
    );
    // Each command a step runs, as a whole line, so that one gate is not found inside another.
    const lines = runs.flatMap((run) => run.split("\n").map((line) => line.trim()));

    test("the Check workflow runs on pushes to v3-effect", () => {
        expect(check.on.push.branches).toContain("v3-effect");
    });

    test("it runs every gate of the port that needs no network", () => {
        // v3:link installs from the pushed branch with pnpm, so it runs where the branch is
        // reachable: in the link job, on a push only (v3/GOAL.md, check 9), tested below.
        // v3:size measures the 3.0 programs and keeps the 2.2.2 figures of the committed
        // v3/SIZE.md, so it runs on every push again. v3:package-ref is no gate: it makes a
        // release's package ref from a commit it is given, by hand, and its pure parts are
        // tested in package-ref.test.ts.
        const gates = Object.keys(manifest("package.json").scripts ?? {}).filter(
            (name) => name.startsWith("v3:") && name !== "v3:link" && name !== "v3:package-ref",
        );
        expect(gates.length).toBeGreaterThan(5);
        for (const gate of gates) {
            // A gate may be given arguments, such as a reporter, after its name.
            const runsGate = (line: string) =>
                line === `bun run ${gate}` || line.startsWith(`bun run ${gate} `);
            expect(lines.some(runsGate)).toBe(true);
        }
    });

    test("check 9: a push installs its own commit from GitHub with pnpm under Node 22.19", () => {
        const link = check.jobs.link;
        expect(link?.if).toBe("github.event_name == 'push'");
        const steps = link?.steps ?? [];
        expect(steps.some((step) => step.with?.["node-version"] === "22.19.0")).toBe(true);
        expect(
            steps.some((step) =>
                (step.run ?? "").startsWith(
                    'bun run v3:link --remote --repo "${{ github.repository }}" --ref "${{ github.sha }}"',
                ),
            ),
        ).toBe(true);
    });

    test("the 3.0 declarations are type-checked from the consumer's floor, TypeScript 5.9, up", () => {
        const versions = check.jobs.typecheck?.strategy?.matrix?.typescript ?? [];
        expect(versions).toContain("~5.9.0");
        expect(
            runs.some((run) =>
                run.includes("packages/tests/surrealdb/typecheck/tsconfig.built.json"),
            ),
        ).toBe(true);
    });
});

describe("decision 3: every package installs from git", () => {
    const published = ["sqon", "connection", "sdk", "node", "wasm", "memory"];

    test("each published package has the prepare script that builds it from a git checkout", () => {
        for (const name of published) {
            expect(manifest(`packages/${name}/package.json`).scripts?.prepare).toBe(
                "bun ../../scripts/prepare.ts",
            );
        }
    });

    test("no published package has a workspace dependency, which pnpm would fetch from git", () => {
        for (const name of published) {
            const { dependencies = {} } = manifest(`packages/${name}/package.json`);
            for (const range of Object.values(dependencies)) {
                expect(range.startsWith("workspace:")).toBe(false);
            }
        }
    });

    test("the SDK builds sqon in, so sqon is a development dependency only", () => {
        const sdk = manifest("packages/sdk/package.json");
        expect(sdk.dependencies?.["@surrealdb/sqon"]).toBeUndefined();
        expect(sdk.devDependencies?.["@surrealdb/sqon"]).toBe("workspace:^");
    });

    test("the connection names sqon as a peer, at the version of sqon in this workspace", () => {
        // Its declarations import sqon's types, and its caller passes sqon's module in, so a
        // program that uses the connection on its own installs sqon beside it.
        const connection = manifest("packages/connection/package.json");
        const sqon = manifest("packages/sqon/package.json");
        expect(connection.peerDependencies?.["@surrealdb/sqon"]).toBe(`^${sqon.version}`);
        expect(connection.dependencies?.["@surrealdb/sqon"]).toBeUndefined();
        expect(connection.devDependencies?.["@surrealdb/sqon"]).toBe("workspace:^");
    });
});

describe("the release publishes both client packages", () => {
    /** A workflow's jobs and steps, parsed, as far as the tests below read them. */
    interface Steps {
        readonly jobs: Readonly<
            Record<
                string,
                {
                    readonly steps: ReadonlyArray<{
                        readonly run?: string;
                        readonly "working-directory"?: string;
                    }>;
                }
            >
        >;
    }
    // A workflow is YAML that this repository wrote, so the type assertion only names what the
    // tests read.
    const workflow = (name: string) =>
        Bun.YAML.parse(text(`.github/workflows/${name}.yml`)) as Steps;
    const runs = (steps: Steps["jobs"][string]["steps"] = []) =>
        steps.flatMap((step) => (step.run ?? "").split("\n").map((line) => line.trim()));
    const jsrIn = (steps: Steps["jobs"][string]["steps"] = []) =>
        steps
            .filter((step) => (step.run ?? "").startsWith("bunx jsr@"))
            .map((step) => step["working-directory"]);

    test("the Check workflow checks the versions and dry-runs both packages on npm and JSR", () => {
        const { jobs } = workflow("check");
        const lines = Object.values(jobs).flatMap((job) => runs(job.steps));
        for (const command of [
            "bun run validate:versions",
            "bun run deploy:sdk --dry-run",
            "bun run deploy:surrealdb --dry-run",
        ]) {
            expect({ command, found: lines.includes(command) }).toEqual({ command, found: true });
        }
        expect(jsrIn(jobs.jsr?.steps)).toEqual(["packages/sdk", "packages/surrealdb"]);
    });

    test("Publish SDK publishes surrealdb after @surrealdb/effect, on npm and on JSR", () => {
        const { jobs } = workflow("publish-sdk");
        const order = (commands: ReadonlyArray<string>, name: string) =>
            commands.findIndex((line) => line.startsWith(`bun run ${name}`));
        const dry = runs(jobs["dry-run-publish"]?.steps);
        expect(order(dry, "deploy:sdk --dry-run")).toBeGreaterThanOrEqual(0);
        expect(order(dry, "deploy:surrealdb --dry-run")).toBeGreaterThan(
            order(dry, "deploy:sdk --dry-run"),
        );
        const published = runs(jobs.publish?.steps);
        const surrealdb = order(published, "deploy:surrealdb");
        expect(order(published, "deploy:sdk")).toBeGreaterThanOrEqual(0);
        expect(surrealdb).toBeGreaterThan(order(published, "deploy:sdk"));
        // surrealdb waits until the registry has the client of its own version.
        expect(
            published
                .slice(0, surrealdb)
                .some((line) => line.includes('npm view "@surrealdb/effect@$version" version')),
        ).toBe(true);
        expect(jsrIn(jobs["dry-run-jsr"]?.steps)).toEqual(["packages/sdk", "packages/surrealdb"]);
        expect(jsrIn(jobs["publish-jsr"]?.steps)).toEqual(["packages/sdk", "packages/surrealdb"]);
    });
});

describe("decision 2: the job that runs v3:parity has the history it reads", () => {
    test("its checkout fetches every commit", () => {
        const job = Bun.YAML.parse(text(".github/workflows/check.yml")) as {
            readonly jobs: {
                readonly v3: {
                    readonly steps: ReadonlyArray<{
                        readonly uses?: string;
                        readonly with?: { readonly "fetch-depth"?: number };
                    }>;
                };
            };
        }; // type assertion: YAML this repository wrote, read only as far as this test needs
        const checkout = job.jobs.v3.steps.find((step) =>
            step.uses?.startsWith("actions/checkout"),
        );
        expect(checkout?.with?.["fetch-depth"]).toBe(0);
    });
});

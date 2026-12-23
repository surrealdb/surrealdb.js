/**
 * The engines decode into the core's own value classes, through the built packages, installed
 * as a user installs them.
 *
 * The built `surrealdb`, `@surrealdb/node` and `@surrealdb/wasm` are copied, manifest and `dist`,
 * into the `node_modules` of a directory outside this repository, beside the `effect` and the
 * native engines this repository installed, and `installed-consumer.mjs` runs there, so that each
 * bare name resolves as it does for a user and no path of this repository's `tsconfig.json`
 * applies. Every value an engine decodes must have the prototype of the class `surrealdb` exports,
 * not only answer `instanceof` (every copy of a value class answers it, by a brand), and encode to
 * the same bytes as the value the server under test sends over WebSocket. The engines' bundles
 * must define no value class of their own.
 *
 * Build the engines first: `bun run build:node` and `bun run build:wasm`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import getPort from "get-port";

const root = resolve(import.meta.dir, "../../../../..");

/** The packages installed from this repository's builds, by name, from their directories. */
const built = {
    "@surrealdb/effect": "packages/sdk",
    "@surrealdb/node": "packages/node",
    "@surrealdb/wasm": "packages/wasm",
} as const;

/** The packages installed as this repository installed them: the peer and the native engines. */
const linked = (): ReadonlyArray<string> => [
    "effect",
    ...readdirSync(join(root, "node_modules/@surrealdb"))
        .filter((name) => name.startsWith("node-native") || name === "wasm-native")
        .map((name) => `@surrealdb/${name}`),
];

/** The files of the engines' bundles, by package. */
const bundles = [
    ["@surrealdb/node", "index.mjs"],
    ["@surrealdb/wasm", "index.mjs"],
    ["@surrealdb/wasm", "worker-agent.mjs"],
] as const;

interface Seen {
    readonly instanceOf: boolean;
    readonly sameClass: boolean;
    readonly constructor: string | null;
    readonly encoded: string;
}
type Report = Readonly<Record<"node" | "wasm" | "ws", Readonly<Record<string, Seen | null>>>>;

let consumer = "";
let server: ReturnType<typeof Bun.spawn> | undefined;
let report: Report | undefined;

beforeAll(async () => {
    for (const directory of Object.values(built)) {
        if (!existsSync(join(root, directory, "dist/index.mjs"))) {
            throw new Error(`${directory} is not built: run bun run build:node and build:wasm`);
        }
    }
    consumer = mkdtempSync(join(tmpdir(), "surrealdb-installed-"));
    for (const [name, directory] of Object.entries(built)) {
        const target = join(consumer, "node_modules", name);
        mkdirSync(target, { recursive: true });
        cpSync(join(root, directory, "package.json"), join(target, "package.json"));
        cpSync(join(root, directory, "dist"), join(target, "dist"), { recursive: true });
    }
    for (const name of linked()) {
        const target = join(consumer, "node_modules", name);
        mkdirSync(dirname(target), { recursive: true });
        symlinkSync(realpathSync(join(root, "node_modules", name)), target);
    }
    cpSync(join(import.meta.dir, "installed-consumer.mjs"), join(consumer, "consumer.mjs"));

    const port = await getPort();
    server = Bun.spawn(
        [
            process.env.SURREAL_EXECUTABLE_PATH ?? "surreal",
            "start",
            "--user",
            "root",
            "--pass",
            "root",
            "--bind",
            `127.0.0.1:${port}`,
            "memory",
        ],
        { stdout: "ignore", stderr: "ignore" },
    );
    for (let attempt = 0; attempt < 100; attempt++) {
        const healthy = await fetch(`http://127.0.0.1:${port}/health`).then(
            (response) => response.ok,
            () => false,
        );
        if (healthy) break;
        await Bun.sleep(100);
    }
    // A server of 3.x does not make the namespace and database a `use` names.
    const defined = await fetch(`http://127.0.0.1:${port}/sql`, {
        method: "POST",
        headers: { Authorization: `Basic ${btoa("root:root")}`, Accept: "application/json" },
        body: "DEFINE NAMESPACE IF NOT EXISTS main; USE NS main; DEFINE DATABASE IF NOT EXISTS main;",
    });
    if (!defined.ok) throw new Error("the server did not start");

    const run = Bun.spawn([process.execPath, "consumer.mjs"], {
        cwd: consumer,
        env: { ...process.env, WS_URL: `ws://127.0.0.1:${port}/rpc` },
        stdout: "pipe",
        stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
        new Response(run.stdout).text(),
        new Response(run.stderr).text(),
        run.exited,
    ]);
    if (code !== 0) throw new Error(`the consumer failed:\n${stderr}`);
    report = JSON.parse(stdout);
}, 60_000);

afterAll(() => {
    server?.kill();
    if (consumer !== "") rmSync(consumer, { recursive: true, force: true });
});

const reported = (): Report => {
    if (report === undefined) throw new Error("the consumer did not run");
    return report;
};

// The WASM engine runs where its loader can fetch its `.wasm`: under Bun, not Node (see the
// consumer). Its bundle is checked below on every runtime.
const engines =
    process.versions.bun === undefined ? (["node"] as const) : (["node", "wasm"] as const);

describe("an engine, installed, decodes into the classes `surrealdb` exports", () => {
    for (const engine of engines) {
        test(`${engine}: every value has the prototype of the core's class`, () => {
            const values = reported()[engine];
            const wrong = Object.entries(values).flatMap(([name, seen]) =>
                seen === null || !seen.instanceOf || !seen.sameClass
                    ? [`${name}: ${seen === null ? "no value" : `a ${seen.constructor}`}`]
                    : [],
            );
            expect(wrong).toEqual([]);
            expect(Object.keys(values).length).toBe(16);
        });

        test(`${engine}: every value encodes as the one the server sends over WebSocket`, () => {
            const { ws, [engine]: values } = reported();
            const compared = Object.entries(ws).flatMap(([name, sent]) =>
                sent === null ? [] : [[name, values[name]?.encoded, sent.encoded] as const],
            );
            // Every class the server under test can send is compared; before 3.0, a file
            // reference is the one it cannot.
            expect(compared.length).toBeGreaterThanOrEqual(15);
            for (const [name, decoded, sent] of compared) {
                expect({ name, encoded: decoded }).toEqual({ name, encoded: sent });
            }
        });
    }

    test("what the server sends over WebSocket has the core's prototype too", () => {
        const sent = Object.values(reported().ws).flatMap((seen) => (seen === null ? [] : [seen]));
        expect(sent.length).toBeGreaterThanOrEqual(15);
        expect(sent.every((seen) => seen.instanceOf && seen.sameClass)).toBe(true);
    });

    test("the engines' bundles define no value class of their own", () => {
        const classes = ["Value", "CborCodec", ...Object.keys(reported().node)];
        for (const [name, file] of bundles) {
            const code = readFileSync(join(consumer, "node_modules", name, "dist", file), "utf8");
            const defined = classes.filter((value) =>
                new RegExp(`\\bclass ${value}(\\$\\d+)?\\b`).test(code),
            );
            expect({ bundle: `${name}/dist/${file}`, defined }).toEqual({
                bundle: `${name}/dist/${file}`,
                defined: [],
            });
        }
    });
});

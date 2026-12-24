/** Disposable 3.x to 4.x recovery rehearsal. Starts separate Node processes
 * for each operation. No caller-supplied path or existing store is accepted. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    cpSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const source = "3.3.5";
const targets = ["4.0.0", "4.0.1", "4.0.2", "4.1.0"];
const manifest = (folder) => JSON.parse(readFileSync(join(root, folder, "package.json"), "utf8"));
const sdk = manifest("packages/sdk");
const wrapper = manifest("packages/node");
// Reuse the workspace's resolved JS versions. Only the native addon varies.
const peers = Object.fromEntries(
    ["effect", ...Object.keys(sdk.dependencies)].map((name) => [
        name,
        manifest(join("node_modules", name)).version,
    ]),
);

function install(work, version) {
    const cwd = join(work, version);
    mkdirSync(cwd);
    const dependencies = { ...peers, "@surrealdb/node-native": version };
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ private: true, dependencies }));
    execFileSync("bun", ["install", "--ignore-scripts"], { cwd, stdio: "inherit" });
    for (const [folder, pkg] of [
        ["sdk", sdk],
        ["node", wrapper],
    ]) {
        const dest = join(cwd, "node_modules", pkg.name);
        mkdirSync(dest);
        writeFileSync(join(dest, "package.json"), JSON.stringify(pkg));
        cpSync(join(root, "packages", folder, "dist"), join(dest, "dist"), { recursive: true });
    }
    cpSync(
        join(root, "packages/tests/surrealdb/runtime/native-recovery.mjs"),
        join(cwd, "probe.mjs"),
    );
}

function snapshot(folder) {
    return readdirSync(folder, { recursive: true })
        .sort()
        .map((name) => {
            const path = join(folder, name);
            const stat = lstatSync(path);
            if (stat.isDirectory()) return [name, "directory"];
            assert(stat.isFile(), "Expected a regular store file");
            return [name, createHash("sha256").update(readFileSync(path)).digest("hex")];
        });
}

function rehearse(work, scheme) {
    const cwd = join(work, scheme);
    mkdirSync(cwd);
    const probe = (version, operation, folder, backend = scheme) =>
        execFileSync(
            process.execPath,
            [join(work, version, "probe.mjs"), version, operation, backend, folder],
            { cwd, stdio: "inherit" },
        );
    probe(source, "seed", "original");
    const original = join(cwd, "original");
    const before = snapshot(original);
    assert(before.length > 0);
    cpSync(original, join(cwd, "export-copy"), { recursive: true });
    probe(source, "export", "export-copy");
    for (const target of targets) {
        const copy = join(cwd, target);
        cpSync(original, copy, { recursive: true });
        assert.deepEqual(snapshot(copy), before);
        probe(target, "refuse", target);
        assert.deepEqual(snapshot(copy), before, "A refused open changed the store");
        probe(source, "verify", target);
        const fresh = `${target}-restored`;
        probe(target, "import", fresh, "surrealkv");
        probe(target, "verify", fresh, "surrealkv");
        console.log(
            `PASS ${scheme} ${source} -> ${target}: unchanged refusal, old read, import and reopened read`,
        );
    }
    assert.deepEqual(snapshot(original), before);
}

assert.equal(process.argv.length, 2, "This check accepts no paths or options");
const work = mkdtempSync(join(tmpdir(), "surreal-recovery-"));
try {
    for (const version of [source, ...targets]) install(work, version);
    for (const scheme of ["surrealkv", "rocksdb"]) rehearse(work, scheme);
} finally {
    rmSync(work, { recursive: true, force: true });
}

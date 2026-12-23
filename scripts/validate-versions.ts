#!/usr/bin/env bun

import { satisfies, valid } from "semver";
import { resolvePackages } from "./utils/package.js";

console.log("🔍 Validating package versions...");

const packages = await resolvePackages();

// Find specific packages
const wasmPackage = packages.get("@surrealdb/wasm");
const nodePackage = packages.get("@surrealdb/node");
const effectPackage = packages.get("@surrealdb/effect");
const promisePackage = packages.get("surrealdb");

if (!wasmPackage || !nodePackage || !effectPackage || !promisePackage) {
    console.log("❌ SDK packages not found");
    process.exit(1);
}

// `surrealdb` re-exports the Promise entry of `@surrealdb/effect` and holds no code, so the two are
// released together, at one version, and `surrealdb` names the client from this workspace.
if (promisePackage.version !== effectPackage.version) {
    console.log("❌ surrealdb and @surrealdb/effect have different versions:");
    console.log(`   surrealdb: ${promisePackage.version}`);
    console.log(`   @surrealdb/effect: ${effectPackage.version}`);
    process.exit(1);
}

if (promisePackage.dependencies?.["@surrealdb/effect"] !== "workspace:^") {
    console.log("❌ surrealdb must depend on @surrealdb/effect as workspace:^");
    process.exit(1);
}

console.log(`✅ surrealdb and @surrealdb/effect have the same version: ${effectPackage.version}`);

// JSR publishes `surrealdb` as `@surrealdb/surrealdb`, whose one import is the npm client. The range
// of that import must cover the client's version, or the JSR package would load another client.
const jsr = await Bun.file(`${promisePackage.path}/jsr.json`).json();
const jsrImport = /^npm:@surrealdb\/effect@([^/]+)\/promise$/.exec(
    jsr.imports?.["@surrealdb/effect/promise"] ?? "",
);

if (
    jsr.name !== "@surrealdb/surrealdb" ||
    !jsrImport?.[1] ||
    !satisfies(effectPackage.version, jsrImport[1], { includePrerelease: true })
) {
    console.log("❌ packages/surrealdb/jsr.json must publish @surrealdb/surrealdb, importing");
    console.log(
        `   npm:@surrealdb/effect@<range>/promise with a range that ${effectPackage.version} satisfies`,
    );
    process.exit(1);
}

console.log(`✅ @surrealdb/surrealdb on JSR imports @surrealdb/effect@${jsrImport[1]}`);

// Check that WASM and Node packages have the same version
if (wasmPackage.version !== nodePackage.version) {
    console.log("❌ @surrealdb/wasm and @surrealdb/node have different versions:");
    console.log(`   @surrealdb/wasm: ${wasmPackage.version}`);
    console.log(`   @surrealdb/node: ${nodePackage.version}`);
    process.exit(1);
}

console.log(`✅ @surrealdb/wasm and @surrealdb/node have the same version: ${wasmPackage.version}`);

const sdkVersion = effectPackage.version;

// The engines are layers of the Effect client, so they name `@surrealdb/effect`, as a peer and as
// the development dependency they are tested with.
function checkDependencies(name: string, list: Record<string, string>) {
    const range = list["@surrealdb/effect"];

    if (!range) {
        console.log(`❌ ${name} does not name @surrealdb/effect`);
        process.exit(1);
    }

    if (!satisfies(sdkVersion, range)) {
        console.log(`❌ SDK version ${sdkVersion} does not satisfy ${range}`);
        process.exit(1);
    }
}

// The native engines determine which SurrealDB a user runs. They are peer
// dependencies so users can choose the engine version, and exact devDependencies
// so we test against a known one. The pin must satisfy the advertised range, and
// both packages must be tested against the same engine.
const engines = [
    [nodePackage, "@surrealdb/node-native"],
    [wasmPackage, "@surrealdb/wasm-native"],
] as const;

const pins: string[] = [];

for (const [pkg, engine] of engines) {
    const range = pkg.peerDependencies[engine];
    const pin = pkg.devDependencies[engine];

    if (!range) {
        console.log(`❌ ${pkg.name} must declare ${engine} as a peer dependency`);
        process.exit(1);
    }

    if (!pin || !valid(pin)) {
        console.log(`❌ ${pkg.name} must pin ${engine} to an exact devDependency, found: ${pin}`);
        process.exit(1);
    }

    if (!satisfies(pin, range, { includePrerelease: true })) {
        console.log(`❌ ${pkg.name}: tested ${engine}@${pin} does not satisfy peer range ${range}`);
        process.exit(1);
    }

    pins.push(pin);
}

if (pins[0] !== pins[1]) {
    console.log("❌ Node and WASM are tested against different engine versions:");
    console.log(`   @surrealdb/node-native: ${pins[0]}`);
    console.log(`   @surrealdb/wasm-native: ${pins[1]}`);
    process.exit(1);
}

console.log(`✅ Both packages are tested against SurrealDB engine ${pins[0]}`);

checkDependencies(nodePackage.name, nodePackage.peerDependencies);
checkDependencies(nodePackage.name, nodePackage.devDependencies);
checkDependencies(wasmPackage.name, wasmPackage.peerDependencies);
checkDependencies(wasmPackage.name, wasmPackage.devDependencies);

console.log("✅ Version ranges are valid");

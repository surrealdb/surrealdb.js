import { rmSync } from "node:fs";
import { parseArgs } from "node:util";
import { channelOf, tarballOf, workspaceRanges } from "./utils/publish.ts";

const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
        "dry-run": {
            type: "boolean",
            default: false,
        },
        continue: {
            type: "boolean",
            default: false,
        },
        channel: {
            type: "string",
        },
    },
});

// Check required files
const packageFile = Bun.file("package.json");
const packageExists = await packageFile.exists();

if (!packageExists) {
    console.error("❌ Required package.json not found");
    process.exit(1);
}

const { name, version } = await packageFile.json();

// The dist-tag: a prerelease is never published as latest.
let channel: string;

try {
    channel = channelOf(version, values.channel);
} catch (error) {
    console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
}

// Packing. `bun pm pack` replaces each `workspace:` range with the version of the workspace's
// package; npm publishes that file, not the directory.
const tarball = tarballOf(name, version);
const packCmd = ["bun", "pm", "pack"];

console.log(`📦 Packing ${name}@${version}...`);

const packCode = await Bun.spawn(packCmd, {
    stdout: "inherit",
    stderr: "inherit",
}).exited;

if (packCode !== 0) {
    if (values.continue) {
        console.log("❌ Pack failed, but continuing...");
        process.exit(0);
    }
    process.exit(packCode);
}

const packed = Bun.spawnSync(["tar", "-xOzf", tarball, "package/package.json"]);
const unresolved =
    packed.exitCode === 0 ? workspaceRanges(JSON.parse(packed.stdout.toString())) : [];

if (packed.exitCode !== 0 || unresolved.length > 0) {
    console.error(`❌ ${tarball} cannot be published:`);
    if (packed.exitCode !== 0) console.error(`   its package.json cannot be read`);
    for (const range of unresolved) console.error(`   ${range}`);
    process.exit(1);
}

// Publishing. Provenance is attested only for a real publish, which runs where the workflow can
// request an OIDC token; a dry run needs none.
const publishCmd = [
    "npm",
    "publish",
    `./${tarball}`,
    ...(values["dry-run"] ? [] : ["--provenance"]),
    "--loglevel",
    "silly",
    "--access",
    "public",
    "--tag",
    channel,
];

if (values["dry-run"]) {
    console.log("🔍 Preparing dry run release...");
    publishCmd.push("--dry-run");
}

console.log(`🚀 Publishing ${name}@${version} to ${channel} in NPM...`);

const publishCode = await Bun.spawn(publishCmd, {
    stdout: "inherit",
    stderr: "inherit",
}).exited;

rmSync(tarball, { force: true });

if (values.continue && publishCode !== 0) {
    console.log("❌ Publish failed, but continuing...");
    process.exit(0);
}

process.exit(publishCode);

/** Release comparison for 3.0.0-alpha.11. See the v3 job for the immutable baseline.
 * One Bun process, one installed peer graph, no server. Report every sample for review. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const limits = { cpu: 20, wall: 25 }; // Percent over alpha.10, unchanged since the alpha.8 pilot.
const digest = (data) => createHash("sha256").update(data).digest("hex");
const baseline = "896d2c09a7125920d05968e70f43ec38eaeebbf3ab67a4ba72a79a889f13549d";

function workload(previous, current, version, width) {
    const a = new previous.CborCodec({ version });
    const b = new current.CborCodec({ version });
    const exact = new current.CborCodec({ version, preserveIntegralFloats: true });
    const bytes = Uint8Array.of(0, 127, 128, 255).buffer;
    const plain = Array.from({ length: width }, () => [2, 1.5, -0, 2, 65536, 16777217, bytes]);
    // The last three integral floats require half, single and double precision respectively.
    const wire = (hex) =>
        Uint8Array.from(Buffer.from((width === 1 ? "81" : "9840") + hex.repeat(width), "hex"));
    const ordinary = wire("8702fb3ff8000000000000f98000021a000100001a0100000144007f80ff");
    const floats = wire("8702fb3ff8000000000000f98000f94000fa47800000fb417000001000000044007f80ff");
    for (const codec of [a, b]) {
        assert.deepEqual(codec.encode(plain), ordinary);
        assert.deepEqual(codec.decode(ordinary), plain);
        assert.deepEqual(codec.decode(floats), plain);
    }
    const explicit = plain.map((row) =>
        row.map((v, i) => (i >= 2 && i <= 5 ? new current.Float(v) : v)),
    );
    assert.deepEqual(exact.encode(explicit), floats);
    const decoded = exact.decode(floats);
    assert.equal(decoded.length, width);
    for (const row of decoded) {
        assert.equal(row[0], 2);
        assert.equal(row[1], 1.5);
        assert.deepEqual(row[6], bytes);
        for (const [i, n] of [-0, 2, 65536, 16777217].entries()) {
            assert(row[i + 2] instanceof current.Float);
            assert(Object.is(row[i + 2].value, n));
        }
    }
    assert.deepEqual(exact.encode(decoded), floats);
    console.log({ version, width, ordinary: digest(ordinary), floats: digest(floats) });
    return [
        ["decode", 65536, () => a.decode(floats), () => b.decode(floats)],
        ["roundtrip", 16384, () => a.decode(a.encode(plain)), () => b.decode(b.encode(plain))],
        ["opt-in decode", 65536, () => b.decode(floats), () => exact.decode(floats)],
    ];
}

function measure(run, n, width) {
    let last;
    const start = process.cpuUsage();
    const t = performance.now();
    for (let i = 0; i < n; i++) last = run();
    const wall = ((performance.now() - t) * 1000) / n;
    const { user, system } = process.cpuUsage(start);
    assert.equal(last.length, width);
    assert(user + system > 0 && wall > 0);
    return { cpu: (user + system) / n, wall };
}

function compare(previous, current) {
    const lines = [
        "### CBOR paired cost, µs per operation",
        `24 alternating pairs. Review above +${limits.cpu}% CPU or +${limits.wall}% wall. Intervals use ranks 7–18 on a shared runner.`,
        "Default paths compare alpha.11 to alpha.10. Opt-in compares alpha.11 preservation to its own default on identical float bytes. CPU includes GC and runtime workers.",
        "",
        "| Dialect | Rows | Path | Metric | Base | New | Paired change | Median interval | Status |",
        "| --- | ---: | --- | --- | ---: | ---: | ---: | ---: | --- |",
    ];
    const median = (values) => {
        const sorted = values.toSorted((a, b) => a - b);
        return (sorted[11] + sorted[12]) / 2;
    };
    let review = false;
    for (const version of [1, 2])
        for (const width of [1, 64]) {
            for (const [path, rows, a, b] of workload(previous, current, version, width)) {
                const n = rows / width;
                const pairs = [];
                for (let pair = -1; pair < 24; pair++) {
                    const result = [];
                    for (const side of pair % 2 === 1 ? [1, 0] : [0, 1])
                        result[side] = measure(side ? b : a, n, width);
                    if (pair < 0) continue;
                    pairs.push(result);
                    console.log(JSON.stringify({ version, width, path, n, pair, result }));
                }
                for (const [metric, limit] of Object.entries(limits)) {
                    const times = (side) => median(pairs.map((p) => p[side][metric])).toFixed(2);
                    const delta = pairs
                        .map(([x, y]) => 100 * (y[metric] / x[metric] - 1))
                        .sort((x, y) => x - y);
                    // Ranks 7 and 18 give a nominal 97.7% sign interval for 24 independent pairs.
                    // Interpret descriptively on a shared runner. Do not gate on timing noise.
                    const mid = median(delta);
                    const status =
                        path === "opt-in decode"
                            ? "cost"
                            : mid > limit
                              ? "review"
                              : delta[17] >= limit
                                ? "inconclusive"
                                : "within";
                    if (status === "review" || status === "inconclusive") review = true;
                    lines.push(
                        `| ${version} | ${width} | ${path} | ${metric} | ${times(0)} | ${times(1)} | ${mid.toFixed(1)}% | ${delta[6].toFixed(1)} to ${delta[17].toFixed(1)}% | ${status} |`,
                    );
                }
            }
        }
    const report = `${lines.join("\n")}\n`;
    console.log(report);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
    if (review) console.log("::warning::CBOR timing or variability needs release review.");
}

const manifest = JSON.parse(fs.readFileSync("packages/sdk/package.json", "utf8"));
if (manifest.version !== "3.0.0-alpha.11") {
    console.log("The alpha.10 comparison applies only to alpha.11.");
    process.exit(0);
}
const ref = "552dc5898f698d1fb88a94f3911cf4f7eef04f67";
const old = execFileSync("git", ["show", `${ref}:dist/index.mjs`], { maxBuffer: 4 * 1024 * 1024 });
assert.equal(digest(old), baseline);
const built = fs.readFileSync("packages/sdk/dist/index.mjs");
const effect = JSON.parse(fs.readFileSync("node_modules/effect/package.json", "utf8")).version;
console.log({ bun: Bun.version, effect, ref, baseline, candidate: digest(built), limits });
const tmp = fs.mkdtempSync(join(tmpdir(), "sdk-codec-"));
try {
    fs.symlinkSync(resolve("node_modules"), join(tmp, "node_modules"), "dir");
    const load = (name, data) => {
        const file = join(tmp, name);
        fs.writeFileSync(file, data);
        return import(file);
    };
    compare(await load("previous.mjs", old), await load("candidate.mjs", built));
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}

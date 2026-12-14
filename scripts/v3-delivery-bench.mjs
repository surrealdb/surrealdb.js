/** Linux release measurement. Use the v3 job's full history, locked dependencies and built SDK. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const read = (path) => JSON.parse(fs.readFileSync(path, "utf8"));
if (read("packages/sdk/package.json").version !== "3.0.0-alpha.11") {
    console.log("The delivery comparison applies only to alpha.11.");
    process.exit(0);
}
assert.equal(process.version, "v22.19.0");
const ref = "552dc5898f698d1fb88a94f3911cf4f7eef04f67";
const digest = (data) => createHash("sha256").update(data).digest("hex");
const old = {
    "package.json": "b2dfdba521fab2018bdc29dacc74b0f91598bcf43cd594413d2d0305b88667b3",
    "dist/index.mjs": "896d2c09a7125920d05968e70f43ec38eaeebbf3ab67a4ba72a79a889f13549d",
    "dist/promise.mjs": "a8fc72ab517d9463c4e16975c00bd53987a15d6bd649a97410c2a13fa3d65633",
};
// Reuse the original limits from eight alpha.8 pilot processes. Three relative median absolute deviations,
// clamped to 10–20% CPU, 15–25% wall and 5–10% RSS. The local installed
// graph and this hosted workspace graph are separate comparisons.
const limits = {
    rss: 5,
    "healthy.32.cpu": 18.418718209562567,
    "retry.8.cpu": 17.123966942148762,
    "retry.32.cpu": 14.009633587451484,
    "retry.32.med": 15,
    "abort.1.cpu": 14.306839186691313,
    "abort.1.med": 19.63577320490605,
    "abort.8.cpu": 13.586168432794201,
};
const sort = (values) => values.toSorted((a, b) => a - b);
function median(values) {
    const x = sort(values);
    return (x[Math.floor((x.length - 1) / 2)] + x[Math.floor(x.length / 2)]) / 2;
}
const tail = (x) => sort(x)[Math.ceil(x.length * 0.95) - 1];

function sample(file) {
    const r = JSON.parse(
        execFileSync(process.execPath, [file], { timeout: 120000, encoding: "utf8" }),
    );
    assert.equal(r.wire, "f9ac36d6815af3d4c9d34b180e20c97fc7c369056fcfcabd54f789c184a61cfd");
    assert.deepEqual(r.counts, {
        version: 74,
        signin: 73,
        begin: 3937,
        query: 4921,
        commit: 1969,
        cancel: 1968,
    });
    assert.equal(r.retries, 984);
    assert.equal(r.sockets, 74);
    assert.equal(r.rows.length, 288);
    const m = { rss: r.rss, "cold.connect": r.connected, "cold.first": r.rows[0].times[0] };
    for (const width of [1, 8, 32])
        for (const kind of ["healthy", "retry", "abort", "queue"]) {
            const rows = r.rows.filter(
                (x) => x.phase === "warm" && x.width === width && x.kind === kind,
            );
            assert.equal(rows.length, 20);
            const times = rows.flatMap((x) => x.times);
            assert.equal(times.length, 20 * width);
            const key = `${kind}.${width}`;
            m[`${key}.cpu`] = median(rows.map((x) => x.cpu));
            m[`${key}.med`] = median(times);
            m[`${key}.tail`] = tail(times);
            if (kind === "queue") {
                m[`wait.${width}.tail`] = tail(rows.flatMap((x) => x.times.map((v) => x.wait + v)));
                m[`reconnect.${width}.med`] = median(rows.map((x) => x.reconnected));
                m[`reconnect.${width}.tail`] = tail(rows.map((x) => x.reconnected));
            }
        }
    for (const v of Object.values(m)) assert(Number.isFinite(v) && v > 0);
    return m;
}

const tmp = fs.mkdtempSync(join(tmpdir(), "sdk-delivery-"));
try {
    fs.symlinkSync(resolve("node_modules"), join(tmp, "node_modules"), "dir");
    console.log({
        ref,
        node: process.version,
        effect: read("node_modules/effect/package.json").version,
        limits,
    });
    const files = ["baseline", "candidate"].map((name, i) => {
        const dir = join(tmp, name);
        fs.mkdirSync(join(dir, "dist"), { recursive: true });
        for (const [path, hash] of Object.entries(old)) {
            const data = i
                ? fs.readFileSync(join("packages/sdk", path))
                : execFileSync("git", ["show", `${ref}:${path}`], { maxBuffer: 4 * 1024 * 1024 });
            if (!i) assert.equal(digest(data), hash);
            console.log(name, path, digest(data));
            fs.writeFileSync(join(dir, path), data);
        }
        assert.equal(read(join(dir, "package.json")).name, "surrealdb");
        const file = join(dir, "sample.mjs");
        fs.copyFileSync("scripts/v3-delivery-sample.mjs", file);
        return file;
    });
    const pairs = [];
    for (let i = 0; i < 24; i++) {
        const pair = [];
        for (const side of i % 2 ? [1, 0] : [0, 1]) pair[side] = sample(files[side]);
        pairs.push(pair);
        console.log(JSON.stringify({ i, pair }));
    }
    const report = [
        "### SDK delivery costs on a synthetic CBOR WebSocket",
        "24 paired processes on each side. Microseconds except RSS (KiB). Cold starts after import. CPU per operation includes the peer. Each width uses 20 warm batches. Tail is p95. Paired median interval uses ranks 7–18.",
        "Queue measures accept to answer. Wait includes reconnect and a held dial of 2 ms. Reconnect measures accept to observed connected. Abort measures interruption to settlement.",
        "Each process verified exact frames, 984 retries, 1969 commits including one applied without an answer, 1968 cancels and no open sockets, remaining listeners or transactions.",
        "",
        "| Path.width.metric | alpha.10 | alpha.11 | Paired % | Interval % | Limit % | Evidence |",
        "|---|---:|---:|---:|---|---:|---|",
    ];
    for (const key of Object.keys(pairs[0][0])) {
        const a = pairs.map(([x]) => x[key]),
            b = pairs.map(([, x]) => x[key]);
        const d = sort(a.map((x, i) => (b[i] / x - 1) * 100));
        const limit = limits[key] ?? (key.endsWith(".cpu") ? 20 : 25);
        const status = d[17] <= limit ? "within" : d[6] > limit ? "review" : "inconclusive";
        report.push(
            `| ${key} | ${median(a).toFixed(1)} | ${median(b).toFixed(1)} | ${median(d).toFixed(1)} | ${d[6].toFixed(1)} to ${d[17].toFixed(1)} | ${limit.toFixed(1)} | ${status} |`,
        );
        if (status !== "within") console.log(`::warning::${key} needs release review (${status}).`);
    }
    const summary = `${report.join("\n")}\n`;
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY)
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}

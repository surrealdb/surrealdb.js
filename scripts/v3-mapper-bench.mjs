/**
 * Release qualification on Linux. After the surql-mapper job's two installs and SDK build,
 * run node scripts/v3-mapper-bench.mjs <built rc.2 package>. See check.yml for the archive.
 * Each pair uses fresh Node processes. Cold includes import and the first render, excluding
 * Node startup. Warm is render time only. Filesystem caches are shared. No server or compiler.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const fixture = resolve("packages/tests/surrealdb/mapper");
const sizes = [1, 32, 1000];
// SHA-256 of the concatenated generated modules for olderThan.surql as people/read0..N-1.
// Keep both releases honest even if a change affects both sets of outputs identically.
const expected = {
    1: "b1b0e780bc30fb4a78fb6ae20382388ab87107af6293e86c5ca3a13cb262586f",
    32: "4882fa260b77f0074f6ec6ccdf49ee4eae17e6d4e792895c3aa513aefe99e49f",
    1000: "c1696a4214831d456dd14c9bf0181e6d48de81d045d1a234df83d34dd1176582",
};

async function measure(mapper, size) {
    const fromKit = createRequire(mapper);
    for (const peer of ["@surrealdb/effect", "effect"]) {
        assert.equal(
            fs.realpathSync(fromKit.resolve(peer)),
            fs.realpathSync(createRequire(import.meta.url).resolve(peer)),
        );
    }
    const sql = fs.readFileSync(join(fixture, "queries/people/olderThan.surql"), "utf8");
    const files = Array.from({ length: size }, (_, i) => ({
        scope: "people",
        name: `read${i}`,
        sql,
    }));
    const start = performance.now();
    const { renderSurqlModule } = await import(mapper);
    const startup = performance.now() - start;
    const render = () => files.map((file) => renderSurqlModule(file));
    const first = render();
    const cold = performance.now() - start;
    const hash = createHash("sha256");
    for (const { text, problems } of first) {
        assert.deepEqual(problems, []);
        hash.update(text);
    }
    assert.equal(hash.digest("hex"), expected[size]);
    for (let i = 0; i < 128; i++) renderSurqlModule(files[i % size]);
    const loops = Math.ceil(1000 / size);
    let warm = 0;
    for (let i = 0; i < loops; i++) {
        const before = performance.now();
        const batch = render();
        warm += performance.now() - before;
        for (let j = 0; j < size; j++) {
            assert.equal(batch[j].text, first[j].text);
            assert.equal(batch[j].problems.length, 0);
        }
    }
    const rss = Number(fs.readFileSync("/proc/self/status", "utf8").match(/^VmHWM:\s+(\d+)/m)?.[1]);
    return {
        import_ms: startup,
        cold_ms: cold,
        cold_us_file: (cold * 1000) / size,
        warm_us_file: (warm * 1000) / (loops * size),
        peak_KiB: rss,
    };
}

function sample(mapper, size) {
    const output = execFileSync(
        process.execPath,
        ["--v8-pool-size=1", import.meta.filename, "--sample", mapper, size.toString()],
        {
            encoding: "utf8",
            env: { ...process.env, UV_THREADPOOL_SIZE: "1" },
        },
    );
    return JSON.parse(output);
}

function median(values) {
    const sorted = values.toSorted((a, b) => a - b);
    const mid = sorted.length / 2;
    return (sorted[mid - 1] + sorted[mid]) / 2;
}

function stats(values) {
    assert.ok(
        values.every((v) => Number.isFinite(v) && v > 0),
        "missing or invalid measurement",
    );
    const middle = median(values);
    const p95 = values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
    const spread = (1.4826 * median(values.map((v) => Math.abs(v - middle)))) / middle;
    return {
        middle,
        spread,
        display: `${middle.toFixed(3)} / ${p95.toFixed(3)} / ${(100 * spread).toFixed(2)}%`,
    };
}

function report(samples, count) {
    const lines = [
        `### Mapper comparison · ${process.version} · ${count} pairs per size`,
        "Median / p95 / relative scaled MAD. Cold includes import. Peak RSS covers the whole process.",
        "",
        "| Files | Metric | rc.2 | rc.11 | Median change | Limit | Review |",
        "|---:|---|---:|---:|---:|---:|---|",
    ];
    let review = false;
    for (const size of sizes) {
        const rows = samples.filter((row) => row.size === size);
        assert.equal(rows.length, count);
        // Frozen from seven rc.2 pilots per size: twice the relative scaled MAD, bounded
        // to 5–25%. Review spread above 25% separately, even when medians are within bounds.
        const limits = {
            import_ms: size === 1000 ? 0.1803363151315998 : 0.25,
            cold_ms: 0.25,
            cold_us_file: 0.25,
            warm_us_file: 0.25,
            peak_KiB: 0.05,
        };
        for (const [metric, limit] of Object.entries(limits)) {
            const a = stats(rows.map((row) => row.rc2[metric]));
            const b = stats(rows.map((row) => row.rc11[metric]));
            const change = b.middle / a.middle - 1;
            const noisy = Math.max(a.spread, b.spread) > 0.25;
            const reason = [change > limit ? "over limit" : "", noisy ? "noisy" : ""]
                .filter(Boolean)
                .join(", ");
            if (reason) review = true;
            lines.push(
                `| ${size} | ${metric} | ${a.display} | ${b.display} | ${(change * 100).toFixed(2)}% | ${(limit * 100).toFixed(2)}% | ${reason || "within"} |`,
            );
        }
    }
    const text = `${lines.join("\n")}\n\n`;
    console.log(text);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
    return review;
}

function compare(root, baseline) {
    // Copy only the built package. Its build dependencies must not supply either peer.
    fs.symlinkSync(resolve("node_modules"), join(root, "node_modules"), "dir");
    const isolate = (label, source, version) => {
        const manifest = JSON.parse(fs.readFileSync(join(source, "package.json"), "utf8"));
        assert.equal(manifest.name, "effect-surrealkit");
        assert.equal(manifest.version, version);
        const target = join(root, label, "node_modules/effect-surrealkit");
        for (const entry of ["package.json", "dist"])
            fs.cpSync(join(source, entry), join(target, entry), { recursive: true });
        return join(target, "dist/mapper.js");
    };
    // The source at the upstream rc.2 tag still carries its original 0.1.0 manifest.
    const rc2 = isolate("rc2", baseline, "0.1.0");
    const rc11 = isolate("rc11", join(fixture, "node_modules/effect-surrealkit"), "1.0.0-rc.11");
    const samples = [];
    for (let pair = 1; pair <= 20; pair++) {
        for (const size of sizes) {
            const row = { pair, size };
            for (const [key, mapper] of Object.entries(pair % 2 ? { rc2, rc11 } : { rc11, rc2 }))
                row[key] = sample(mapper, size);
            samples.push(row);
            console.log(JSON.stringify(row));
        }
        if (pair === 10 && !report(samples, pair)) return;
    }
    if (report(samples, 20))
        console.log("::warning::Mapper timing or variability needs release review.");
}

if (process.argv[2] === "--sample") {
    console.log(JSON.stringify(await measure(process.argv[3], Number(process.argv[4]))));
} else {
    const root = fs.mkdtempSync(join(tmpdir(), "mapper-"));
    try {
        compare(root, process.argv[2]);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

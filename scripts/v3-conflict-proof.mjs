/**
 * Manual only. After bun ci and bun run build:sdk, use
 * SURREAL_BIN=surreal bun scripts/v3-conflict-proof.mjs
 * The single-statement overlap uses a timed event and is unsuitable as a CI gate.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { CborCodec, Database, isTransactionConflict, Namespace } from "@surrealdb/effect";
import { SurrealClient } from "@surrealdb/effect/promise";
import { Redacted, Schedule } from "effect";

const bin = process.env.SURREAL_BIN && Bun.which(process.env.SURREAL_BIN);
assert(bin, "Set SURREAL_BIN to the local surreal executable");
const build = execFileSync(bin, ["version"], { encoding: "utf8" }).trim();
const release = build.split(" ")[0];
const version = release.split("+")[0];
assert(
    ["3.0.5", "3.1.6", "3.2.6", "3.3.4", "3.3.5", "4.0.2", "4.2.0-nightly"].includes(version),
    build,
);
const classified = version !== "3.0.5";
const reruns = version.startsWith("4.");
const none = Schedule.recurs(0);
const wire = new CborCodec({});
const clients = [];
const reserve = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
const address = `127.0.0.1:${reserve.port}`;
reserve.stop(true);
const pass = crypto.randomUUID();
const server = Bun.spawn(
    [
        bin,
        "start",
        "--user",
        "root",
        "--pass",
        pass,
        "--bind",
        address,
        "--log",
        "surrealdb::core::dbs=debug",
        "memory",
    ],
    {
        env: {
            TOKIO_WORKER_THREADS: "2",
            RAYON_NUM_THREADS: "2",
            SURREAL_TELEMETRY: "false",
            SURREAL_NO_BANNER: "true",
        },
        stdout: "pipe",
        stderr: "pipe",
    },
);
const logs = Promise.all(
    [server.stdout, server.stderr].map((stream) => new Response(stream).text()),
);
async function connect() {
    const calls = [];
    class Socket extends WebSocket {
        send(bytes) {
            calls.push(wire.decode(new Uint8Array(bytes)).method);
            super.send(bytes);
        }
    }
    const db = await SurrealClient.connect(`ws://${address}/rpc`, {
        requestTimeout: "15 seconds",
        reconnect: none,
        transport: { dial: (url) => new Socket(url, "cbor") },
    });
    clients.push(db);
    await db.signin({ username: "root", password: Redacted.make(pass) });
    if (clients.length === 1)
        await db.query("DEFINE NAMESPACE txproof; USE NS txproof; DEFINE DATABASE demo");
    await db.use({ namespace: Namespace("txproof"), database: Database("demo") });
    return { db, calls };
}

async function observe(b, expected) {
    const before = b.calls.length;
    const rows = await b.db.query(select);
    assert.deepEqual(rows, [[expected]]);
    assert.deepEqual(b.calls.slice(before), ["query"]);
    return rows[0][0];
}
const select = "SELECT VALUE n FROM contested:one";
const add = "UPDATE contested:one SET n += ";
const value = async (db, sql) => {
    const [rows] = await db.query(sql);
    assert.equal(rows.length, 1);
    return rows[0].n;
};
async function interactive(a, b, readFirst, retry) {
    await a.db.query("UPSERT contested:one SET n = 0");
    a.calls.length = b.calls.length = 0;
    let attempts = 0,
        wins = 0;
    async function winner() {
        await b.db.withTransaction(
            async (tx) => {
                wins++;
                assert.equal(await value(tx, add + 10), 10);
            },
            { retryConflicts: none },
        );
    }
    const success = retry && classified;
    const outcome = await a.db
        .withTransaction(
            async (tx) => {
                attempts++;
                if (readFirst && attempts === 1) {
                    assert.deepEqual(await tx.query(select), [[0]]);
                    await winner();
                }
                assert.equal(await value(tx, add + 1), attempts === 1 ? 1 : 11);
                if (!readFirst && attempts === 1) await winner();
            },
            { retryConflicts: Schedule.recurs(Number(retry)) },
        )
        .then(
            () => ({ ok: true }),
            (error) => ({ ok: false, error }),
        );
    assert.equal(outcome.ok, success);
    const { error } = outcome;
    const unit = ["begin", "query", "commit"];
    assert.equal(attempts, success ? 2 : 1);
    assert.equal(wins, 1);
    assert.deepEqual(a.calls, [
        "begin",
        ...(readFirst ? ["query"] : []),
        "query",
        "commit",
        ...(success ? unit : []),
    ]);
    assert.deepEqual(b.calls, unit);
    if (!success) {
        assert.equal(error?._tag, classified ? "SurrealQueryError" : "SurrealServerInternalError");
        assert.equal(isTransactionConflict(error), classified);
        if (!classified) assert.equal(error.kind, "Internal");
    }
    const final = await observe(b, success ? 11 : 10);
    return { readFirst, retry, attempts, wins, commit: error?._tag ?? "ok", final };
}

async function statement(a, b) {
    await a.db.query(
        "UPDATE contested:one SET n = 0; DEFINE EVENT hold ON contested WHEN $after.slow = true THEN { SLEEP 500ms; }",
    );
    a.calls.length = b.calls.length = 0;
    let settled = false;
    const result = value(a.db, `${add}1, slow = true`)
        .catch((e) => e)
        .finally(() => {
            settled = true;
        });
    await Bun.sleep(100);
    assert.deepEqual(a.calls, ["query"]);
    assert.equal(await value(b.db, add + 10), 10);
    assert.equal(settled, false, "the writes did not overlap");
    const answer = await result;
    assert.deepEqual(a.calls, ["query"]);
    assert.deepEqual(b.calls, ["query"]);
    if (reruns) assert.equal(answer, 11);
    else {
        assert.equal(answer?._tag, "SurrealQueryError");
        assert.equal(isTransactionConflict(answer), classified);
    }
    const final = await observe(b, reruns ? 11 : 10);
    return { clientSends: a.calls.length, answer: answer?._tag ?? answer, final };
}

let report;
try {
    const until = AbortSignal.timeout(120000);
    for (;;) {
        until.throwIfAborted();
        assert.equal(server.exitCode, null);
        const response = await fetch(`http://${address}/version`, {
            signal: AbortSignal.timeout(1000),
        }).catch(() => undefined);
        if (response?.ok) {
            assert((await response.text()).includes(release));
            break;
        }
        await Bun.sleep(100);
    }
    const a = await connect(),
        b = await connect();
    await a.db.query("DEFINE TABLE contested");
    const trials = [];
    for (const readFirst of [false, true])
        for (const retry of [false, true]) trials.push(await interactive(a, b, readFirst, retry));
    const single = await statement(a, b);
    report = { build, classified, trials, single };
} finally {
    const closed = await Promise.allSettled(clients.map((c) => c.close({ timeout: 5000 })));
    server.kill();
    const timer = setTimeout(() => server.kill("SIGKILL"), 3000);
    await server.exited;
    clearTimeout(timer);
    for (const result of closed) assert.equal(result.status, "fulfilled");
}
const retries = (await logs)
    .join("\n")
    .split("\n")
    .filter((line) => line.includes("a statement lost a retryable transaction conflict"));
assert.equal(retries.length, reruns ? 1 : 0);
if (reruns) assert(retries[0].trim().endsWith("attempt=1"));
console.log(JSON.stringify({ ...report, serverRetryLogs: retries.length }));

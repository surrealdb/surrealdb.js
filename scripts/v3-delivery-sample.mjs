/** Run only from v3-delivery-bench.mjs. This in-process CBOR peer never opens a network connection. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CborCodec, SurrealTransactionOutcomeUnknownError, Uuid } from "@surrealdb/effect";
import { SurrealClient } from "@surrealdb/effect/promise";
import { Redacted, Schedule } from "effect";

const digest = createHash("sha256");
const wire = new CborCodec({});
const sockets = [],
    open = new Set(),
    counts = {};
const ids = new Set();
let issued = 0,
    mode,
    gate,
    retries = 0,
    dropped = false;
const refused = {
    status: "ERR",
    kind: "Query",
    details: { kind: "TransactionConflict" },
    result: "conflict",
    time: "1ms",
};
class Socket extends EventTarget {
    protocol = "cbor";
    readyState = 0;
    listeners = 0;
    closes = 0;
    addEventListener(...args) {
        super.addEventListener(...args);
        this.listeners++;
    }
    removeEventListener(...args) {
        super.removeEventListener(...args);
        this.listeners--;
    }
    accept() {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
    }
    drop() {
        this.dropped = true;
        this.readyState = 3;
        this.dispatchEvent(new Event("close"));
    }
    close() {
        this.readyState = 3;
        this.closes++;
    }
    send(frame) {
        digest.update(new Uint8Array(frame));
        const { id, method, params, txn } = wire.decode(new Uint8Array(frame));
        counts[method] = (counts[method] ?? 0) + 1;
        let result = null;
        if (method === "signin" || method === "authenticate") result = "synthetic";
        else if (method === "version") result = "surrealdb-4.0.2";
        else if (method === "begin") {
            result = new Uuid(`00000000-0000-4000-8000-${String(++issued).padStart(12, "0")}`);
            open.add(String(result));
        } else if (method === "query") {
            if (mode !== "queue") assert(open.has(String(txn)));
            const n = params[1].n;
            if (mode === "retry" && !ids.has(n)) {
                ids.add(n);
                retries++;
                result = [refused];
            } else result = [{ status: "OK", time: "1ms", result: n }];
        } else if (method === "cancel" || method === "commit")
            assert(open.delete(String(params[0])));
        else assert.fail(method);
        if (method === "commit" && mode === "lost") {
            queueMicrotask(() => this.drop());
            return;
        }
        const data = wire.encode({ id, result });
        queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data })));
    }
}
const dial = () => {
    const s = new Socket();
    sockets.push(s);
    if (dropped) gate.resolve(s);
    else queueMicrotask(() => s.accept());
    return s;
};
const ts = () => performance.now() * 1000;
const start = ts();
const db = await SurrealClient.connect("ws://127.0.0.1:8000/rpc", {
    auth: () => ({ username: "fixture", password: Redacted.make("synthetic") }),
    transport: { dial },
    reconnect: Schedule.spaced("1 millis"),
    requestTimeout: "5 seconds",
});
const connected = ts() - start;
const rows = [];
const query = (client, n) => client.query("RETURN $n", { bindings: { n } });
const schedule = Schedule.recurs(1);
async function batch(kind, width, phase) {
    mode = kind;
    ids.clear();
    const numbers = Array.from({ length: width }, (_, i) => i);
    const before = { ...counts },
        controllers = numbers.map(() => new AbortController());
    const ready = Promise.withResolvers();
    let waiting = 0,
        done = 0,
        reconnected = 0;
    const cpu = process.cpuUsage();
    let t0 = ts(),
        t = t0;
    if (kind === "queue") {
        dropped = true;
        gate = Promise.withResolvers();
        sockets.at(-1).drop();
        assert.equal(await db.status(), "reconnecting");
    }
    const times = [];
    const promises = numbers.map(async (n) => {
        if (kind === "queue") {
            assert.deepEqual(await query(db, n), [n]);
        } else {
            const controller = controllers[n];
            const result = db.withTransaction(
                async (tx, signal) => {
                    const values = await query(tx, n);
                    if (kind === "abort") {
                        if (++waiting === width) ready.resolve();
                        await new Promise((resolve) =>
                            signal.addEventListener(
                                "abort",
                                () => {
                                    done++;
                                    resolve();
                                },
                                { once: true },
                            ),
                        );
                    }
                    return values;
                },
                kind === "healthy" ? {} : { retryConflicts: schedule, signal: controller.signal },
            );
            if (kind === "abort")
                await assert.rejects(result, (e) => e === controller.signal.reason);
            else assert.deepEqual(await result, [n]);
        }
        times.push(ts() - t);
    });
    if (kind === "queue") {
        const socket = await gate.promise;
        await delay(2);
        assert.equal(before.query, counts.query);
        t = ts();
        socket.accept();
        for await (const status of db.statusChanges({ timeout: 5000 })) {
            if (status === "connected") break;
        }
        assert.equal(await db.status(), "connected");
        reconnected = ts() - t;
    } else if (kind === "abort") {
        await ready.promise;
        t = ts();
        for (const c of controllers) c.abort("cancel");
    }
    await Promise.all(promises);
    const elapsed = ts() - t0;
    const usage = process.cpuUsage(cpu);
    const calls = Object.fromEntries(
        Object.entries(counts)
            .filter(([k, v]) => before[k] !== v)
            .map(([k, v]) => [k, v - (before[k] ?? 0)]),
    );
    const expected =
        kind === "queue"
            ? { version: 1, signin: 1, query: width }
            : kind === "abort"
              ? { begin: width, query: width, cancel: width }
              : kind === "retry"
                ? { begin: 2 * width, query: 2 * width, cancel: width, commit: width }
                : { begin: width, query: width, commit: width };
    assert.deepEqual(calls, expected);
    assert.equal(times.length, width);
    assert.equal(open.size, 0);
    assert.equal(done, kind === "abort" ? width : 0);
    rows.push({
        kind,
        width,
        phase,
        times,
        cpu: (usage.user + usage.system) / width,
        elapsed,
        reconnected,
        wait: t - t0,
        calls,
        done,
    });
}
try {
    for (const width of [1, 8, 32])
        for (const kind of ["healthy", "retry", "abort", "queue"]) {
            await batch(kind, width, "first");
            for (let i = 0; i < 3; i++) await batch(kind, width, "prime");
            for (let i = 0; i < 20; i++) await batch(kind, width, "warm");
        }
} finally {
    await db.close();
}
// Losing an applied commit's reply must not trigger a retry, even with a schedule.
mode = "lost";
dropped = false;
const before = { ...counts };
const lost = await SurrealClient.connect("ws://127.0.0.1:8000/rpc", {
    transport: { dial },
    reconnect: Schedule.recurs(0),
    requestTimeout: "5 seconds",
});
try {
    await assert.rejects(
        lost.withTransaction((tx) => query(tx, 0), { retryConflicts: schedule }),
        SurrealTransactionOutcomeUnknownError,
    );
} finally {
    await lost.close();
}
assert.deepEqual(counts, {
    ...before,
    version: before.version + 1,
    begin: before.begin + 1,
    query: before.query + 1,
    commit: before.commit + 1,
});
assert.equal(open.size, 0);
for (const socket of sockets) {
    assert.equal(socket.listeners, 0);
    assert.equal(socket.closes, socket.dropped ? 0 : 1);
    assert.equal(socket.readyState, 3);
}
console.log(
    JSON.stringify({
        wire: digest.digest("hex"),
        connected,
        rows,
        counts,
        sockets: sockets.length,
        retries,
        rss: process.resourceUsage().maxRSS,
    }),
);

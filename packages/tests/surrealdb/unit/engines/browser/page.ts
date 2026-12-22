/**
 * The program `worker.browser.ts` runs in a browser. It is type-checked against the engine's
 * source, and bundled with the built entry in its place, as an application imports it, so
 * `WasmEngine.layerWorker` makes its worker from the default script beside the entry. Each check
 * posts what it saw to `/result`, and the test reads it there.
 */

import {
    Database,
    DateTime,
    Namespace,
    RecordId,
    Surreal,
    SurrealCallTerminatedError,
    SurrealConnectError,
    Table,
    type Transport,
    Uuid,
} from "@surrealdb/effect";
import { SurrealClient } from "@surrealdb/effect/promise";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { WasmEngine, type WasmStorage } from "../../../../../wasm/src-ts/index.ts";

/** What one check saw, or why it failed. */
export interface Seen {
    readonly name: string;
    readonly ok: boolean;
    readonly value: unknown;
}

const namespace = Namespace("browser");
const database = Database("browser");

const client = (engine: Transport.EngineTransportLayer) =>
    Layer.provideMerge(Surreal.layer({ namespace, database }), engine);

const person = new Table("person");

/** A record created is read back, and a live query sees one created after it. */
const inMemory = Effect.gen(function* () {
    const db = yield* Surreal;
    yield* db.query("DEFINE TABLE person");
    const live = yield* db.live(person);
    yield* db.create(person, { content: { name: "Ada" } });
    const [event] = yield* Stream.runCollect(Stream.take(live.events, 1));
    const [names] = yield* db.query("SELECT VALUE name FROM person");
    const [sum] = yield* db.query("RETURN 1 + 1");
    return {
        action: event?.action,
        names,
        sum,
    };
}).pipe(Effect.scoped, Effect.provide(client(WasmEngine.layerWorker({ storage: "memory" }))));

/** Data written through the legacy scheme is there when the engine opens the same store again. */
const legacyName = (store: `indxdb://${string}`) =>
    Effect.gen(function* () {
        const write = Effect.gen(function* () {
            const db = yield* Surreal;
            yield* db.create(person, { content: { name: "Grace" } });
        }).pipe(Effect.provide(client(WasmEngine.layerWorker({ storage: store }))));
        yield* write;
        return yield* Effect.gen(function* () {
            const db = yield* Surreal;
            const [names] = yield* db.query("SELECT VALUE name FROM person");
            return names;
        }).pipe(Effect.provide(client(WasmEngine.layerWorker({ storage: store }))));
    });

/** The engine in the page's own thread. */
const local = Effect.gen(function* () {
    const db = yield* Surreal;
    const [answer] = yield* db.query("RETURN 'local'");
    return answer;
}).pipe(Effect.provide(client(WasmEngine.layerLocal({ storage: "memory" }))));

const root = `proof-${crypto.randomUUID()}`;
const mainStore = `surrealkv://${root}` as const;
const open = (storage: WasmStorage, createWorker?: () => Worker) =>
    SurrealClient.connect(
        client(WasmEngine.layerWorker({ storage, ...(createWorker ? { createWorker } : {}) })),
    );
async function refused(engine: Transport.EngineTransportLayer) {
    try {
        const db = await SurrealClient.connect(client(engine));
        await db.close();
        return false;
    } catch (error) {
        if (!(error instanceof SurrealConnectError)) throw error;
        return true;
    }
}
const read = "SELECT VALUE branch FROM marker:one";
const uid = new Uuid("01890a5d-ac96-774b-bcce-b302099a8057");
const at = new DateTime("2026-01-01T00:00:00.123456789Z");
const amount = 9_007_199_254_740_993n;
const key = new RecordId("nested", [new RecordId("owner", uid), { when: at, amount }]);

async function persistent() {
    const start = performance.now();
    const a = await open(mainStore);
    const openMs = Math.round(performance.now() - start);
    try {
        const version = await a.version();
        await a.query(
            "DEFINE TABLE marker; CREATE marker:one SET branch = 'a'; DEFINE TABLE nested",
        );
        await a.query("CREATE $key SET stamp=$at, owner=$uid, amount=$amount", {
            key,
            at,
            uid,
            amount,
        });
        const locked = await refused(WasmEngine.layerWorker({ storage: mainStore }));
        const b = await open(`surrealkv://${root}-b`);
        try {
            await b.query("DEFINE TABLE marker; CREATE marker:one SET branch = 'b'");
            return {
                version,
                openMs,
                locked,
                first: await a.query(read),
                second: await b.query(read),
            };
        } finally {
            await b.close();
        }
    } finally {
        await a.close();
    }
}

const fields = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null;

async function reopened() {
    const db = await open(`indxdb://${root}`);
    try {
        const [rows] = await db.query("SELECT * FROM $key", { key });
        const row: unknown = Array.isArray(rows) ? rows[0] : undefined;
        if (!fields(row) || !(row.id instanceof RecordId) || !Array.isArray(row.id.id))
            return false;
        const [owner, part] = row.id.id;
        if (!(owner instanceof RecordId) || !fields(part)) return false;
        // instanceof alone accepts the shared symbols of a second SDK bundle.
        const same = (value: unknown, expected: Uuid | DateTime) =>
            typeof value === "object" &&
            value !== null &&
            Object.getPrototypeOf(value) === Object.getPrototypeOf(expected) &&
            String(value) === String(expected);
        return {
            branch: await db.query(read),
            records:
                Object.getPrototypeOf(row.id) === RecordId.prototype &&
                Object.getPrototypeOf(owner) === RecordId.prototype &&
                row.id.table.name === "nested" &&
                owner.table.name === "owner",
            uuid: same(row.owner, uid) && same(owner.id, uid),
            nanos: same(row.stamp, at) && same(part.when, at),
            integers: row.amount === amount && part.amount === amount,
        };
    } finally {
        await db.close();
    }
}

async function onPage() {
    const directory = await navigator.storage.getDirectory();
    const created = await directory.getDirectoryHandle(root);
    return {
        opfs: created.name === root,
        current: await refused(WasmEngine.layerLocal({ storage: `surrealkv://${root}-local` })),
        previous: await refused(WasmEngine.layerLocal({ storage: `indxdb://${root}-local` })),
    };
}
const bounded = <A>(wait: Promise<A>) =>
    Effect.runPromise(
        Effect.timeout(
            Effect.promise(() => wait),
            "15 seconds",
        ),
    );

async function localInWorker() {
    const worker = new Worker(new URL("./local.js", import.meta.url), { type: "module" });
    try {
        const result = Promise.withResolvers<unknown>();
        worker.onmessage = (e) => result.resolve(e.data);
        worker.onerror = (e) => result.reject(e);
        worker.postMessage(mainStore);
        return await bounded(result.promise);
    } finally {
        worker.terminate();
    }
}

async function pressure(fail = false) {
    let pulls = 0,
        cancels = 0,
        terminated = 0;
    const cancel = Promise.withResolvers<void>();
    const createWorker = () => {
        const worker = new Worker(
            new URL(fail ? "./observed.mjs#stop" : "./observed.mjs", import.meta.url),
            { type: "module" },
        );
        worker.addEventListener("message", (event: MessageEvent<unknown>) => {
            if (!fields(event.data)) return;
            if (event.data.observed === "pull") pulls++;
            if (event.data.observed === "cancel") {
                cancels++;
                cancel.resolve();
            }
        });
        if (fail) worker.addEventListener("error", (e) => e.preventDefault());
        const stop = worker.terminate.bind(worker);
        worker.terminate = () => {
            terminated++;
            stop();
        };
        return worker;
    };
    const db = await open(mainStore, createWorker);
    // A pause must not drain the remaining two MiB of results across the bridge.
    const sql = `RETURN 1; RETURN 2; ${"RETURN $payload; ".repeat(128)}`;
    const rows = () =>
        db
            .queryRows(sql, { bindings: { payload: "x".repeat(16384) }, timeout: 15000 })
            [Symbol.asyncIterator]();
    const result: Record<string, unknown> = {};
    const paused = rows();
    try {
        const stream = rows();
        if (fail) {
            const reason = (e: unknown) =>
                e instanceof SurrealCallTerminatedError ? e.reason : "unexpected";
            result.interrupted = await stream.next().then(() => "succeeded", reason);
            result.later = await db
                .query("RETURN 7", undefined, { timeout: 5000 })
                .then(() => "succeeded", reason);
        } else {
            // The first statement needs begin, value and finished. Independent RPCs
            // give the worker two turns while the consumer deliberately stays idle.
            result.first = (await stream.next()).value;
            await db.query("RETURN 7");
            const before = pulls;
            await db.query("RETURN 8");
            result.before = before;
            result.afterPause = pulls;
            result.second = (await stream.next()).value;
            await stream.return?.();
            await bounded(cancel.promise);
            result.cancelled = cancels;
            result.after = pulls;
            result.reusable = await db.query(read);
            // Close with another reader still paused after the first row.
            result.blocked = (await paused.next()).value;
        }
    } finally {
        const start = performance.now();
        await db.close();
        result.closeMs = Math.round(performance.now() - start);
    }
    if (!fail) {
        result.afterClose = await paused.next().then(
            () => "unexpected",
            (error: unknown) => (error instanceof DOMException ? error.name : "unexpected"),
        );
        result.finished = (await paused.next()).done;
    }
    const reopened = await open(mainStore);
    try {
        return { ...result, terminated, branch: await reopened.query(read) };
    } finally {
        await reopened.close();
    }
}

const report = (seen: Seen) =>
    Effect.promise(() =>
        fetch("/result", { method: "POST", body: JSON.stringify(seen) }).then(() => undefined),
    );

const check = <A, E>(name: string, program: Effect.Effect<A, E>) =>
    Effect.flatMap(Effect.exit(program), (exit) =>
        report(
            exit._tag === "Success"
                ? { name, ok: true, value: exit.value }
                : { name, ok: false, value: String(exit.cause) },
        ),
    );

const store = `indxdb://surrealdb-browser-test-${Date.now()}` as const;

await Effect.runPromise(
    Effect.gen(function* () {
        yield* check("worker, in memory", inMemory);
        yield* check("worker, legacy scheme", legacyName(store));
        yield* check("local, in memory", local);
        yield* check("persistent", Effect.promise(persistent));
        yield* check("reopened", Effect.promise(reopened));
        yield* check("onPage", Effect.promise(onPage));
        yield* check("localInWorker", Effect.promise(localInWorker));
        yield* check(
            "pressure",
            Effect.promise(() => pressure()),
        );
        yield* check(
            "death",
            Effect.promise(() => pressure(true)),
        );
        yield* report({ name: "done", ok: true, value: null });
    }),
);

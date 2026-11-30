/**
 * The program `worker.browser.ts` runs in a browser. It is type-checked against the engine's
 * source, and bundled with the built entry in its place, as an application imports it, so
 * `WasmEngine.layerWorker` makes its worker from the default script beside the entry. Each check
 * posts what it saw to `/result`, and the test reads it there.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { Database, Namespace, Surreal, Table, type Transport } from "surrealdb";
import { WasmEngine } from "../../../../../wasm/src-ts/index.ts";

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

/** Data written to IndexedDB is there when the engine opens the same store again. */
const inIndexedDb = (store: `indxdb://${string}`) =>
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
        yield* check("worker, in IndexedDB", inIndexedDb(store));
        yield* check("local, in memory", local);
        yield* report({ name: "done", ok: true, value: null });
    }),
);

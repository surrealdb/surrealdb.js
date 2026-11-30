/**
 * Runs the shop against an embedded SurrealDB and drives it as customers would: a rush of orders
 * for the last few lamps, watched live through the order feed.
 *
 * Set SURREAL_URL (and SURREAL_USER and SURREAL_PASS) to run it against a server instead, for
 * example `ws://127.0.0.1:8000/rpc`.
 */
import { SurrealClient } from "@surrealdb/effect";
import { createNodeEngines } from "@surrealdb/node";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { createRemoteEngines } from "surrealdb";
import { serve } from "./server";
import { attempts, setup, stock } from "./shop";

const Db = SurrealClient.layerConfig(
    {
        url: Config.URL("SURREAL_URL").pipe(Config.withDefault(new URL("mem://"))),
        namespace: Config.String("SURREAL_NS").pipe(Config.withDefault("shop")),
        database: Config.String("SURREAL_DB").pipe(Config.withDefault("demo")),
        username: Config.String("SURREAL_USER").pipe(
            Config.option,
            Config.map((o) => (o._tag === "Some" ? o.value : undefined)),
        ),
        password: Config.Redacted("SURREAL_PASS").pipe(
            Config.option,
            Config.map((o) => (o._tag === "Some" ? o.value : undefined)),
        ),
    },
    // Engines are code rather than configuration: ws:// and http://, and the embedded mem://,
    // rocksdb:// and surrealkv://
    { driver: { engines: { ...createRemoteEngines(), ...createNodeEngines() } } },
);

const runtime = ManagedRuntime.make(Db);

await runtime.runPromise(
    Effect.gen(function* () {
        yield* SurrealClient.request((db) =>
            db.query(
                "DEFINE NAMESPACE IF NOT EXISTS shop; USE NS shop; DEFINE DATABASE IF NOT EXISTS demo;",
            ),
        );
        yield* setup;
        yield* stock([
            { key: "lamp", name: "Desk lamp", stock: 5, price: 40 },
            { key: "chair", name: "Office chair", stock: 3, price: 150 },
        ]);
    }),
);

const server = serve(runtime);
const base = `http://localhost:${server.port}`;
console.log(`The shop is open at ${base}\n`);

// Watch the order feed, as a dashboard would
const closeFeed = new AbortController();
const feed = await fetch(`${base}/orders/feed`, { signal: closeFeed.signal });
const received: string[] = [];
const reading = (async () => {
    const reader = feed.body?.pipeThrough(new TextDecoderStream()).getReader();
    if (!reader) return;
    for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        for (const event of value.split("\n\n").filter(Boolean)) received.push(event);
    }
})();
await Bun.sleep(200);

// Twelve customers try to buy one lamp each, all at once. There are five.
const order = (product: string, quantity: number) =>
    fetch(`${base}/orders`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ product, quantity }),
    }).then(async (response) => ({ status: response.status, body: await response.json() }));

const rush = await Promise.all(Array.from({ length: 12 }, () => order("lamp", 1)));

const sold = rush.filter((r) => r.status === 201).length;
const refused = rush.filter((r) => r.status === 409).length;
console.log(`Rush for lamps: ${sold} sold, ${refused} refused as out of stock`);
console.log(`Transactions run: ${attempts.count} for 12 orders (conflicts are retried)\n`);

// The errors a caller sees, each as a status code
const mistakes = await Promise.all([order("sofa", 1), order("chair", 0), order("chair", 7)]);
for (const [what, result] of [
    ["an unknown product", mistakes[0]],
    ["a quantity of zero", mistakes[1]],
    ["more chairs than there are", mistakes[2]],
] as const) {
    console.log(`Ordering ${what}: ${result?.status} ${JSON.stringify(result?.body)}`);
}

const products = (await (await fetch(`${base}/products`)).json()) as {
    id: string;
    stock: number;
}[];
console.log(`\nStock left: ${products.map((p) => `${p.id} ${p.stock}`).join(", ")}`);

await Bun.sleep(300);
console.log(
    `The order feed saw ${received.filter((e) => e.startsWith("event: purchase")).length} purchases live`,
);

closeFeed.abort();
await reading.catch(() => {});
server.stop(true);
await runtime.dispose();

if (sold !== 5 || products.find((p) => p.id === "product:lamp")?.stock !== 0) {
    console.error("\nThe shop sold more lamps than it had");
    process.exit(1);
}

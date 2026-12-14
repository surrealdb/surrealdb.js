<br>

<p align="center">
    <img width=120 src="https://raw.githubusercontent.com/surrealdb/icons/main/surreal.svg" />
</p>

<h1 align="center">@surrealdb/wasm</h1><br/>
<p align="center">Embedded SurrealDB engine for the browser</p>

<br>

<p align="center">
    <img width=74 src="https://raw.githubusercontent.com/surrealdb/icons/main/webassembly.svg" />
</p>

<br>

<p align="center">
    <a href="https://github.com/surrealdb/surrealdb.js"><img src="https://img.shields.io/badge/status-stable-ff00bb.svg?style=flat-square"></a>
    &nbsp;
    <a href="https://surrealdb.com/docs/sdk/javascript"><img src="https://img.shields.io/badge/docs-view-44cc11.svg?style=flat-square"></a>
    &nbsp;
    <a href="https://www.npmjs.com/package/@surrealdb/wasm"><img src="https://img.shields.io/npm/v/@surrealdb/wasm?style=flat-square"></a>
</p>

<p align="center">
    <a href="https://surrealdb.com/discord"><img src="https://img.shields.io/discord/902568124350599239?label=discord&style=flat-square&color=5a66f6"></a>
    &nbsp;
    <a href="https://twitter.com/surrealdb"><img src="https://img.shields.io/badge/twitter-follow_us-1d9bf0.svg?style=flat-square"></a>
    &nbsp;
    <a href="https://www.linkedin.com/company/surrealdb/"><img src="https://img.shields.io/badge/linkedin-connect_with_us-0a66c2.svg?style=flat-square"></a>
</p>

## Documentation

View the JavaScript SDK documentation [here](https://surrealdb.com/docs/sdk/javascript), including the [embedded engines](https://surrealdb.com/docs/languages/javascript/concepts/embedded-engines) concept page and the [WebAssembly engine reference](https://surrealdb.com/docs/languages/javascript/engines/wasm).

## Effect SDK 3.0

Use the matching `surrealdb` and `@surrealdb/wasm` builds with one copy of
Effect. The separate `@surrealdb/wasm-native` peer contains the database.
Pin that peer independently. The 4.0.0 wrapper was checked in Chromium with
native 4.0.0, 4.0.2 and 4.1.0. To identify the running engine, call
`await db.version()`.

### Storage in a browser

| Storage option | Where to run it | Lifetime |
| --- | --- | --- |
| `memory` | Page or dedicated worker | One engine instance |
| `surrealkv://notes` | Dedicated worker | A named database in the origin private file system (OPFS) |
| `indxdb://notes` | Dedicated worker on the tested 4.x engines | Older spelling for that same OPFS database |

From a page, use `WasmEngine.layerWorker` for persistent storage. It starts
a dedicated worker. From wrapper 4.2.0, interrupting the layer while the
worker is still opening terminates that worker. There is no automatic
startup deadline. Set a timeout or pass an abort signal to the caller.
After the handshake the ordinary close timeout applies.
`WasmEngine.layerLocal` runs in the current thread. It
can open an OPFS store if the caller is already in a dedicated worker.
Opening a persistent store directly on the page fails with
`SurrealConnectError`. These 4.x results do not establish the behavior of a
3.x native module.

The database name belongs to the browser origin. A second worker opening the
same database can wait for the current owner to release it, then fail with
`SurrealConnectError` if the lock is still held. Different names can be open
at the same time. Close the owning client before handing the name to another
worker. An abnormal worker exit can delay lock release. Reopen and check the
stored result before deciding whether to repeat an interrupted write.

The legacy spelling does not prove that an older IndexedDB database has
been migrated. Keep any original data until a separate recovery check has
verified it. Browser storage may be evicted. Only the page can request
persistent storage with `navigator.storage.persist()`.

### Promise client

```ts
import { WasmEngine } from "@surrealdb/wasm";
import { Layer } from "effect";
import { Database, Namespace, Surreal } from "surrealdb";
import { SurrealClient } from "surrealdb/promise";

const engine = WasmEngine.layerWorker({ storage: "surrealkv://notes" });
const live = Surreal.layer({
    namespace: Namespace("main"),
    database: Database("main"),
}).pipe(Layer.provideMerge(engine));

const db = await SurrealClient.connect(live);
try {
    await db.query("DEFINE TABLE IF NOT EXISTS note SCHEMALESS");
    await db.query("UPSERT note:example SET title = 'Hello'");
    const [titles] = await db.query("SELECT VALUE title FROM note:example");
} finally {
    await db.close();
}
```

Close while the application can still await completion. A page unload
handler cannot reliably finish asynchronous cleanup. Stopping a streamed
query stops the reader and releases its scope. It does not undo statements
that have already run.

### Effect on the current thread

```ts
import { WasmEngine } from "@surrealdb/wasm";
import { Effect, Layer } from "effect";
import { Surreal } from "surrealdb";

const live = Surreal.layer().pipe(
    Layer.provideMerge(WasmEngine.layerLocal({ storage: "memory" })),
);
const program = Effect.flatMap(Surreal, (db) => db.query("RETURN 42"));
const answer = await Effect.runPromise(Effect.provide(program, live));
```

### Bundling

The default worker is a module named `worker-agent.mjs` beside the wrapper
entry. Bundle its imports too and make the native `index_bg.wasm` asset
available to the loader with the `application/wasm` media type. If the
bundler moves the worker, pass a `createWorker` factory that creates one
fresh dedicated module worker per layer acquisition. The wrapper exports
the worker entry as `@surrealdb/wasm/worker`.

## Contributing

This package is part of the [surrealdb.js](https://github.com/surrealdb/surrealdb.js) monorepo. See the [main README](https://github.com/surrealdb/surrealdb.js/blob/main/README.md) for local setup, build commands, and contribution guidelines.

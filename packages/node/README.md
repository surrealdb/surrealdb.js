<br>

<p align="center">
    <img width=120 src="https://raw.githubusercontent.com/surrealdb/icons/main/surreal.svg" />
</p>

<h1 align="center">@surrealdb/node</h1><br/>
<p align="center">Embedded SurrealDB engine for Node.js, Bun, and Deno</p>

<br>

<p align="center">
    <img width=74 src="https://raw.githubusercontent.com/surrealdb/icons/main/nodejs.svg" />
</p>

<br>

<p align="center">
    <a href="https://github.com/surrealdb/surrealdb.js"><img src="https://img.shields.io/badge/status-stable-ff00bb.svg?style=flat-square"></a>
    &nbsp;
    <a href="https://surrealdb.com/docs/sdk/javascript"><img src="https://img.shields.io/badge/docs-view-44cc11.svg?style=flat-square"></a>
    &nbsp;
    <a href="https://www.npmjs.com/package/@surrealdb/node"><img src="https://img.shields.io/npm/v/@surrealdb/node?style=flat-square"></a>
</p>

<p align="center">
    <a href="https://surrealdb.com/discord"><img src="https://img.shields.io/discord/902568124350599239?label=discord&style=flat-square&color=5a66f6"></a>
    &nbsp;
    <a href="https://twitter.com/surrealdb"><img src="https://img.shields.io/badge/twitter-follow_us-1d9bf0.svg?style=flat-square"></a>
    &nbsp;
    <a href="https://www.linkedin.com/company/surrealdb/"><img src="https://img.shields.io/badge/linkedin-connect_with_us-0a66c2.svg?style=flat-square"></a>
</p>

## Documentation

View the JavaScript SDK documentation [here](https://surrealdb.com/docs/sdk/javascript), including the [embedded engines](https://surrealdb.com/docs/languages/javascript/concepts/embedded-engines) concept page and the [Node.js engine reference](https://surrealdb.com/docs/languages/javascript/engines/node).

## What is this package?

**`@surrealdb/node`** is a native engine plugin for the SurrealDB JavaScript SDK. It embeds SurrealDB directly in your server-side JavaScript runtime using a NAPI addon, so you can run databases in-process without a separate server.

Despite the name, this package works in **Node.js**, **Bun**, and **Deno**. It is not used in browsers - use [`@surrealdb/wasm`](https://www.npmjs.com/package/@surrealdb/wasm) for that.

## Effect SDK 3.0

Use the matching SDK, Node wrapper and one copy of Effect. The separate
`@surrealdb/node-native` peer contains the actual database. Pin the engine
and wrapper independently and check the version you loaded.

```ts
import { NodeEngine } from "@surrealdb/node";
import { Effect } from "effect";

const version = await Effect.runPromise(NodeEngine.version);
const memory = NodeEngine.layer({ storage: "memory" });
```

Use `NodeEngine.layer` for a normal scoped client. For a directory that must
be reused, removed or handed to another process, create one
`ownedNodeStorage` per acquisition. Give it an outer scope that stays open through the wait. Build its layer once. A second independent
build fails with `SurrealConnectError` and leaves the first receipt intact.

### Promise client

```ts
import { ownedNodeStorage } from "@surrealdb/node";
import { Effect, Exit, Layer, Scope } from "effect";
import { Surreal } from "@surrealdb/effect";
import { SurrealClient } from "@surrealdb/effect/promise";

const scope = await Effect.runPromise(Scope.make());
try {
    const owner = await Effect.runPromise(
        Scope.provide(ownedNodeStorage({ storage: "surrealkv://demo" }), scope),
    );
    const db = await SurrealClient.connect(
        Surreal.layer().pipe(Layer.provideMerge(owner.layer)),
    );
    try {
        await db.query("RETURN 42");
    } finally {
        await db.close();
        await Effect.runPromise(owner.awaitReleased("5 seconds"));
    }
} finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
}
```

### Effect program

```ts
import { ownedNodeStorage } from "@surrealdb/node";
import { Effect, Layer } from "effect";
import { Surreal } from "@surrealdb/effect";

const program = Effect.gen(function* () {
    const owner = yield* ownedNodeStorage({ storage: "surrealkv://demo" });
    const live = Surreal.layer().pipe(Layer.provideMerge(owner.layer));
    const query = Effect.flatMap(Surreal, (db) => db.query("RETURN 42"));
    const answer = yield* Effect.exit(Effect.provide(query, live));
    const release = yield* Effect.exit(owner.awaitReleased("5 seconds"));
    return { answer, release };
});
const result = await Effect.runPromise(Effect.scoped(program));
```

The two exits keep the request outcome separate from the storage outcome.
Check both. A successful release means the native `free()` completed. Other
processes can still compete for the directory.

### Bounding the wait for startup

A native open can take longer than a request deadline. If waiting must be
interruptible, give `ownedNodeStorage` a second argument, a dedicated application
scope for startup work. Keep this scope separate from the observer and the
client. The owning application must retain it until every outstanding native
acquisition settles.

```ts
import { ownedNodeStorage } from "@surrealdb/node";
import { Effect, Layer, Scope } from "effect";
import { Surreal } from "@surrealdb/effect";
import { SurrealClient } from "@surrealdb/effect/promise";

async function connect(startup: Scope.Scope, observer: Scope.Scope) {
    const owner = await Effect.runPromise(
        Scope.provide(ownedNodeStorage({ storage: "surrealkv://demo" }, startup), observer),
    );
    const result = await SurrealClient.connect(
        Surreal.layer().pipe(Layer.provideMerge(owner.layer)),
        { timeout: 1500 },
    ).then(
        client => ({ ok: true as const, client }),
        cause => ({ ok: false as const, cause }),
    );
    return { result, owner };
}
```

Create both scopes at application startup. If the connection succeeds,
close the client when its work finishes. While the native connect
is pending, a timeout or abort ends the caller's wait. After acquisition,
including notification setup, the ordinary shutdown budget still applies.
A native call already in progress can still hold a file lock. The supervisor releases a late result exactly once. Wait for
`owner.awaitReleased("5 seconds")` before reusing the directory. On
`pending`, keep the observer and check again. Close the observer after
handling the receipt, then close the startup scope during application
shutdown. Closing the startup scope joins native work and can wait without
a deadline if the addon never answers. A closed startup scope, or using the
observer itself as the startup scope, refuses the acquisition before opening
the store. The original one-argument form retains its original wait behavior.

### Shutdown and storage

`db.close()` ends client dispatch and never rejects. An interrupted caller can
leave a native statement running. Closing the client requests release once,
and the native engine can retain its file lock until that statement ends.
The ordinary close keeps its existing bounded wait and diagnostics.
Only reuse the directory after the owner's `awaitReleased` succeeds.

Each wait is capped at five seconds. The typed `NodeStorageReleaseError`
distinguishes five outcomes.

- `owner-closed` means the observing scope closed before the engine confirmed release.
- `invalid-timeout` means the wait was negative or its duration could not be read.
- `pending` means release has not been confirmed by the deadline. Keep the
  owner and wait again, without repeating the write or calling `free()`.
- `failed` means native release failed. Do not assume the lock was released.
- `not-opened` means acquiring this engine failed. Inspect the original
  `SurrealConnectError`.

The wait bounds observation of release. It cannot interrupt native startup or a running statement. Interrupting a wait stops that observer only. The owner keeps the same
outcome for concurrent and repeated waits.

Use `memory`, `surrealkv://path`, or `rocksdb://path` with an addon that
supports that backend. For versioned SurrealKV on native 4.0.2 and 4.1.0,
use `surrealkv://path?versioned=true`. Both reject the older
`surrealkv+versioned://path` spelling even though the wrapper still accepts it
for older engines. No automatic path rewrite occurs. Browser persistence has
a separate worker and storage contract in `@surrealdb/wasm`.

### Recover a 3.x store on 4.x

Use this route when a 4.x native addon refuses a directory written by 3.x,
or before changing the engine that opens an existing store. With
`@surrealdb/node-native` 4.0.0, 4.0.1, 4.0.2 and 4.1.0, the embedded client
has no supported in-place conversion switch. Setting
`SURREAL_EXPERIMENTAL_UPGRADE_FROM_3X`, adding a URL option or changing the
storage scheme did not enable conversion in the tested builds.

1. Stop writers. Close every client and confirm storage release as above.
   Keep the original directory, a verified backup and the old dependency lockfile.
2. Use the matching 3.x reader on a copy. Select each namespace and database
   and save its export separately. On the Effect SDK's Promise client,
   `await db.export()` returns SurrealQL text.
3. Open a **new, empty directory** with the pinned 4.x addon. Select the same
   namespace and database, then run `await db.import(text)`. Close the client
   and await storage release before reopening with an independent reader.
4. Compare row counts, IDs, exact values and index definitions before cutover.
   If verification fails, keep the old deployment and reconcile any newer writes.

This checks current data. Verify history, permissions, secrets and external
artifacts separately. Keep the original backup even after a successful import.

From a source checkout with Node 22.19+ and Bun, run the disposable check on
a host with binaries for all five addon versions. It accepts no store paths.
Bun installs the pinned native peers in temporary directories. Each pair checks
that a refused open leaves file contents unchanged, the 3.3.5 reader still
works and a fresh SurrealKV restore survives a process restart.

```sh
bun install --frozen-lockfile
bun run build:sdk
bun run build:node
node scripts/v3-native-recovery.mjs
```

## Requirements

- ES modules (`import`) - CommonJS (`require`) is not supported
- A compatible `surrealdb` SDK version (see `peerDependencies` in `package.json`)
- Node.js, Bun, or Deno on a supported platform (native binaries are published per OS/architecture)

## Contributing

This package is part of the [surrealdb.js](https://github.com/surrealdb/surrealdb.js) monorepo. See the [main README](https://github.com/surrealdb/surrealdb.js/blob/main/README.md) for local setup, build commands, and contribution guidelines.

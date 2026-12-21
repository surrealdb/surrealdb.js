<br>

<p align="center">
    <img width=120 src="https://raw.githubusercontent.com/surrealdb/icons/main/surreal.svg" />
</p>

<h1 align="center">SurrealDB JavaScript SDK</h1><br/>
<p align="center">Connect to remote and embedded SurrealDB instances</p>

> This is 3.0, an Effect-native port of the SDK, built on a contributor's fork. It is a proposal: SurrealDB has not reviewed or released it. See [`MIGRATING.md`](./MIGRATING.md) for the way from 2.x.

<br>

<p align="center">
    <img width=74 src="https://raw.githubusercontent.com/surrealdb/icons/main/javascript.svg" />
    &nbsp;
    <img width=74 src="https://raw.githubusercontent.com/surrealdb/icons/main/webassembly.svg" />
    &nbsp;
    <img width=74 src="https://raw.githubusercontent.com/surrealdb/icons/main/nodejs.svg" />
</p>

<br>

<p align="center">
    <a href="https://github.com/surrealdb/surrealdb.js"><img src="https://img.shields.io/badge/status-stable-ff00bb.svg?style=flat-square"></a>
    &nbsp;
    <a href="https://surrealdb.com/docs/sdk/javascript"><img src="https://img.shields.io/badge/docs-view-44cc11.svg?style=flat-square"></a>
    &nbsp;
    <a href="https://www.npmjs.com/package/surrealdb"><img src="https://img.shields.io/npm/v/surrealdb?style=flat-square"></a>
    &nbsp;
    <a href="https://www.npmjs.com/package/surrealdb"><img src="https://img.shields.io/npm/dm/surrealdb?style=flat-square"></a>
    &nbsp;
    <a href="https://deno.land/x/surrealdb"><img src="https://img.shields.io/npm/v/surrealdb?style=flat-square&label=deno"></a>
</p>

<p align="center">
    <a href="https://surrealdb.com/discord"><img src="https://img.shields.io/discord/902568124350599239?label=discord&style=flat-square&color=5a66f6"></a>
    &nbsp;
    <a href="https://twitter.com/surrealdb"><img src="https://img.shields.io/badge/twitter-follow_us-1d9bf0.svg?style=flat-square"></a>
    &nbsp;
    <a href="https://www.linkedin.com/company/surrealdb/"><img src="https://img.shields.io/badge/linkedin-connect_with_us-0a66c2.svg?style=flat-square"></a>
    &nbsp;
    <a href="https://www.youtube.com/@SurrealDB"><img src="https://img.shields.io/badge/youtube-subscribe-fc1c1c.svg?style=flat-square"></a>
</p>

## Documentation

View the SDK documentation [here](https://surrealdb.com/docs/sdk/javascript).

## Learn SurrealDB

- A Tour of SurrealDB: https://surrealdb.com/learn/tour
- Aeon's Surreal Renaissance (Interactive book): https://surrealdb.com/learn/book
- Documentation: https://surrealdb.com/docs

## Packages

Install the client you want, and the engine and utility packages only as needed. `surrealdb` is the Promise client. `@surrealdb/effect` is the Effect client that `surrealdb` runs on.

| Package | npm | Description | Readme |
| --- | --- | --- | --- |
| **`surrealdb`** | [`surrealdb`](https://www.npmjs.com/package/surrealdb) | Official database client with a Promise API - connect, query, live subscriptions, sessions | [Read more](./packages/surrealdb/README.md) |
| **`@surrealdb/effect`** | [`@surrealdb/effect`](https://www.npmjs.com/package/@surrealdb/effect) | The same client with an Effect API: services, layers, typed errors and Streams | [Read more](./packages/sdk/README.md) |
| **`@surrealdb/connection`** | not published on its own | The connection machine the client runs; bundled into `@surrealdb/effect` | |
| **`@surrealdb/sqon`** | [`@surrealdb/sqon`](https://www.npmjs.com/package/@surrealdb/sqon) | Value types, CBOR/JSON codecs, and core utilities (re-exported by `surrealdb`) | [Read more](./packages/sqon/README.md) |
| **`@surrealdb/wasm`** | [`@surrealdb/wasm`](https://www.npmjs.com/package/@surrealdb/wasm) | Embedded SurrealDB engine for browsers (`mem://`, `indxdb://`) | [Read more](./packages/wasm/README.md) |
| **`@surrealdb/node`** | [`@surrealdb/node`](https://www.npmjs.com/package/@surrealdb/node) | Embedded SurrealDB engine for Node.js, Bun, and Deno | [Read more](./packages/node/README.md) |
| **`@surrealdb/memory`** | [`@surrealdb/memory`](https://www.npmjs.com/package/@surrealdb/memory) | Typed HTTP client for the Agent Memory API | [Read more](./packages/memory/README.md) |

### Building the source

Use Bun 1.4.5 for this workspace. The version 3 lockfile pins the matcher
used by Expo fingerprinting. The override belongs to the demo build.
The built client keeps its original runtime dependencies. The
[mapper fixture](packages/tests/surrealdb/mapper) checks statements
from SurrealKit rc.11.

### Quick start

Install the Promise client, or the Effect client with `effect` and TypeScript.

```sh
bun add surrealdb
bun add @surrealdb/effect effect
```

Reusing a Promise `queryRows` iterable starts another query. Keep the
first result if you need to inspect it twice. For authentication
failures, `serverError` on a mapped `SurrealAuthenticationError` gives
access to the original typed refusal when present.

The two packages run the same client.

**The Effect API** (`@surrealdb/effect`): every operation returns an `Effect` or a `Stream`, and the client is a service you get by providing a layer.

```ts
import * as Effect from "effect/Effect";
import { Surreal } from "@surrealdb/effect";

const program = Effect.gen(function* () {
    const db = yield* Surreal;
    return yield* db.query("RETURN 1");
});

await Effect.runPromise(
    program.pipe(Effect.provide(Surreal.layerWebSocket("wss://my-instance.aws-euw1.surreal.cloud/rpc"))),
);
```

`Surreal.layerConfig` builds the same layer from Effect `Config`: the address, the namespace, the database and a system user, its password read with `Config.Redacted`, the transport chosen by the address's scheme.

**The Promise API** (`surrealdb`): the same operations as Promises and async iterables, with plain values. A program imports nothing from `effect`: each name, password and token is a string, and `reconnect` takes 2.x's options. A rejection is the same tagged error the core fails with.

```ts
import { SurrealClient } from "surrealdb";

const db = await SurrealClient.connect("wss://my-instance.aws-euw1.surreal.cloud/rpc", {
    namespace: "app",
    database: "main",
    auth: { username: "root", password: "root" },
});
console.log(await db.query("RETURN 1"));
await db.close();
```

`@surrealdb/effect` has four entries: `@surrealdb/effect`, `@surrealdb/effect/schema` (Effect Schema decoders), `@surrealdb/effect/promise` and `@surrealdb/effect/testing` (a test transport). `surrealdb` re-exports `@surrealdb/effect/promise`.

For installation options, connection setup, query examples, live queries, embedded engines, and TypeScript notes, see the [**`@surrealdb/effect` package readme**](./packages/sdk/README.md).

### Choosing the embedded engine version

`@surrealdb/node` and `@surrealdb/wasm` don't bundle SurrealDB. The engine ships separately as `@surrealdb/node-native` and `@surrealdb/wasm-native`, declared as peer dependencies, so you choose which SurrealDB release runs in your process. It is independent of the version of the driver package.

```jsonc
// package.json
{
    "dependencies": {
        "@surrealdb/effect": "^3.0.0-0",
        "effect": "4.1.7",
        "@surrealdb/node": "^4.2.0",
        // Pin exactly for reproducible builds, or use a range to follow new releases
        "@surrealdb/node-native": "4.0.0"
    }
}
```

If you don't install the engine yourself, your package manager picks the newest release inside the peer range. See the [`@surrealdb/node`](./packages/node/README.md#choosing-the-engine-version) and [`@surrealdb/wasm`](./packages/wasm/README.md#choosing-the-engine-version) readmes for details.

## Contributing

### Local setup

This is a [Bun](https://bun.sh) project, not Node.js. It works across all major runtimes, however.

#### Supported environments

- [Deno](https://deno.land)
- [Node.js](https://nodejs.org)
- [Bun](https://bun.sh)
- Web Browsers

### Requirements

- Bun
- SurrealDB (for testing)

### TypeScript

We recommend TypeScript 7.1. The SDK also supports TypeScript 5, 6, and 7.0. Starting with TypeScript 6, the compiler defaults the `types` option to `[]`. List the ambient types your project uses in `tsconfig.json`:

```json
{
    "compilerOptions": {
        "types": ["node"]
    }
}
```

### Build for all supported environments

For Deno, no build is needed. For all other environments run:

`bun run build`

### The embedded engines

`@surrealdb/node` and `@surrealdb/wasm` are the SDK-facing half of the embedded
engines. The database itself is built in the
[SurrealDB repository](https://github.com/surrealdb/surrealdb) and published as
`@surrealdb/node-native` and `@surrealdb/wasm-native`, so nothing here needs a
Rust toolchain.

To develop against an unpublished engine, build the two packages in that
repository and register them, then link each into the package that consumes it:

```bash
cd <surrealdb>/surrealdb/node && bun run build && bun link
cd ../wasm && bun run build && bun link
cd <surrealdb.js>/packages/node && bun link --no-save @surrealdb/node-native
cd ../wasm && bun link --no-save @surrealdb/wasm-native
```

The committed manifests pin a published version, so `bun install` on its own
installs from the registry; the `bun link` in the consuming package is what
overrides it. Keep `--no-save` — without it `bun link` rewrites the manifest to a
`link:` specifier, which resolves to nothing on a clean checkout and takes every
CI job down at `bun install`. To go back to the published engine, reinstall the
consuming package with `bun install --force`.

One consequence of linking rather than installing: a linked package sits outside
this project, and Vite's dev server refuses to serve files from there, so
`demo:wasm` answers `403` for the WebAssembly module until the engine repository
is added to `server.fs.allow`. A published dependency is inside `node_modules`
and needs nothing.

### Code quality

`bun run qa` - apply formatting and safe fixes

`bun run qau` - apply formatting and unsafe fixes

`bun run qc` - check code quality

`bun run qts` - TypeScript type check using 7.1 (currently the beta)

`bun run qtsw` - TypeScript type check in watch mode

Run `bun run build` before the first workspace type check to generate the embedded engine declarations.

To check with another compiler version, run, for example, `bunx --package typescript@~5.8.0 tsc --noEmit`. Declaration bundling and Agent Memory code generation use the legacy TypeScript compiler API.

VS Code's built-in language service uses the legacy workspace SDK. Run `bun run qts` for TypeScript 7.1 diagnostics.

### Run tests

`bun run test` - the 3.0 integration suite against a local `surreal` binary, over WebSocket, HTTP and both embedded engines

`bun run test:node`, `bun run test:wasm` - the tests of each embedded engine's layer, against the built engine, with no server

`bun run v3:unit` - the tests that need no server

`bun run test:conformance` - SurrealDB's protocol conformance scenarios

### PRs

Before you commit, please format and lint your code accordingly to check for errors, and ensure all tests still pass.

### Editor extensions

For local development the [Bun extension](https://marketplace.visualstudio.com/items?itemName=oven.bun-vscode) and [Biome extension](https://marketplace.visualstudio.com/items?itemName=biomejs.biome) for VSCode are helpful.

### Directory structure

- `./biome.json` - code quality settings
- `./scripts` - build and publish scripts
- `./packages/sdk` - JavaScript SDK (`surrealdb` on npm)
- `./packages/connection` - the connection machine the SDK bundles
- `./packages/sqon` - SQON value types and codecs
- `./packages/node` - embedded Node.js engine
- `./packages/wasm` - embedded WebAssembly engine
- `./packages/memory` - Agent Memory HTTP client
- `./packages/tests` - test suite (`surrealdb/` for the SDK, `memory/` for Agent Memory)
- `./v3` - the design of 3.0: its decisions, shape, and ledgers
- `./demo/wasm` - WebAssembly demo
- `./demo/node` - Node.js demo
- `./demo/expo` - Expo / React Native demo

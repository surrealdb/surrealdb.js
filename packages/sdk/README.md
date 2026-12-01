# surrealdb

The SurrealDB JavaScript SDK, 3.0: an Effect-native client for remote and embedded SurrealDB.

> This is 3.0, an Effect-native port of the SDK, built on a contributor's fork. It is a proposal: SurrealDB has not reviewed or released it. Coming from 2.x? Read [`MIGRATING.md`](../../MIGRATING.md): it lists every 2.x export and member with its 3.0 form, and what 3.0 does not have yet.

## Install

```sh
bun add surrealdb effect
```

`effect` is a peer dependency. The package is ESM only.

## Two ways in

The package has four entries, which share one copy of the client:

| Entry | What it has |
| --- | --- |
| `surrealdb` | The Effect API: the `Surreal` service, its layers, the tagged errors, the values |
| `surrealdb/schema` | Effect Schema codecs and validating constructors of the brands |
| `surrealdb/promise` | `SurrealClient`: the same operations as Promises and async iterables |
| `surrealdb/testing` | A scripted transport, for tests that need no server |

### The Effect API

Every operation returns an `Effect` or a `Stream`. The client is a service, provided by a layer.

```ts
import * as Effect from "effect/Effect";
import { Surreal } from "surrealdb";

const program = Effect.gen(function* () {
    const db = yield* Surreal;
    return yield* db.query("RETURN 1");
});

await Effect.runPromise(
    program.pipe(Effect.provide(Surreal.layerWebSocket("wss://my-instance.aws-euw1.surreal.cloud/rpc"))),
);
```

### The Promise facade

```ts
import { SurrealClient } from "surrealdb/promise";

await using db = await SurrealClient.connect("wss://my-instance.aws-euw1.surreal.cloud/rpc");
console.log(await db.query("RETURN 1"));
```

A rejection is the same tagged error the core fails with.

## Connecting

```ts
const layer = Surreal.layerWebSocket("ws://127.0.0.1:8000/rpc", {
    namespace: Namespace("app"),
    database: Database("main"),
    auth: Auth.provider(Effect.succeed({ username: "root", password: Redacted.make("root") })),
    reconnect: Schedule.exponential("1 second"),
});
```

`Surreal.layerHttp(url, config)` builds the client over HTTP, and `Surreal.layer(config)` builds it over any transport layer in the context. An address is typed by its scheme: a `string` from configuration goes through `isWebSocketUrl` or `isHttpUrl` first. Give the address with its `/rpc` path. What a transport cannot do, such as live queries over HTTP, is a capability in the requirements of the operation, so a program that needs it does not compile over a transport without it.

### From Effect `Config`

`Surreal.layerConfig` reads the address, the namespace, the database and a system user from Effect `Config`, and builds `layerWebSocket` or `layerHttp` by the address's scheme. Each field is a `Config` of its own, or the whole is one. The password is read with `Config.Redacted`, so it never prints, and the user signs in through a credentials provider, so a session is signed in again after a reconnect.

```ts
import * as Config from "effect/Config";

const layer = Surreal.layerConfig({
    url: Config.String("SURREAL_URL"),
    namespace: Config.String("SURREAL_NAMESPACE").pipe(Config.map(Namespace)),
    database: Config.String("SURREAL_DATABASE").pipe(Config.map(Database)),
    user: Config.all({
        username: Config.String("SURREAL_USER"),
        password: Config.Redacted("SURREAL_PASS"),
    }),
});
```

The values come from the context's `ConfigProvider`, the environment by default. A `Config` that cannot be read fails the layer with its `ConfigError`, and an address of neither scheme with `SurrealConnectError`. The address's type decides the layer's capabilities: an address read as text may be either transport's, so the layer has the two both have, `Capability.Endpoints` and `Capability.Transfer`. For live queries, sessions, interactive transactions and streamed rows, read it as a WebSocket address, for example with `Config.schema(Schema.TemplateLiteral(["wss://", Schema.String]), "SURREAL_URL")`. The second argument takes the configuration both transports take, such as `requestTimeout`, and each transport's own under `webSocket` (`reconnect`, `transport`) and `http` (`transport`).

## Queries and records

```ts
const db = yield* Surreal;
const all = yield* db.select(person, { decoder: Schema.Array(Person) });
const one = yield* db.create(new RecordId("person", "ada"), {
    content: { name: "Ada" },
    decoder: Person,
});
```

`query`, `select`, `create`, `insert`, `update`, `upsert`, `delete`, `relate` and `run` each take a `decoder`. A typed statement runs with `db.execute(statement, ...args)`.

## Transactions

```ts
yield* db.withTransaction(
    (tx) =>
        Effect.gen(function* () {
            yield* tx.create(new RecordId("account", "a"), { content: { balance: 10 } });
            yield* tx.create(new RecordId("account", "b"), { content: { balance: 0 } });
            return "moved";
        }),
    { retryConflicts: Schedule.recurs(3) },
);
```

The transaction commits when the body succeeds and is cancelled when it fails or is interrupted. The handle cannot be used after the body ends. With `retryConflicts` the body runs again in a new transaction, so set it only for a body that is safe to run twice.

## Live queries

```ts
Effect.scoped(
    Effect.gen(function* () {
        const db = yield* Surreal;
        const live = yield* db.live(person, { decoder: Person, restart: true });
        yield* live.events.pipe(
            Stream.take(10),
            Stream.runForEach((event) =>
                event.action === "GAP" ? Effect.void : Effect.log(event.action, event.value.name),
            ),
        );
    }),
);
```

Leaving the scope kills the query.

## Errors

Every operation declares its exact error union, and each error is a tagged value:

```ts
db.select(new RecordId("person", "nobody")).pipe(
    Effect.catchTag("SurrealNotFoundError", () => Effect.succeed(undefined)),
    Effect.retry({ while: isTransactionConflict, times: 3 }),
);
```

`deliveryOf(error)` says whether the request reached the server: `never-sent`, `outcome-unknown` or `answered`.

## Embedded engines

`@surrealdb/node` and `@surrealdb/wasm` provide a transport layer for `Surreal.layer`:

```ts
import * as Layer from "effect/Layer";
import { Surreal } from "surrealdb";
import { NodeEngine } from "@surrealdb/node";

const Live = Surreal.layer().pipe(Layer.provideMerge(NodeEngine.layer({ storage: "memory" })));
```

In the browser, `WasmEngine.layerLocal({ storage })` runs the engine in the page and `WasmEngine.layerWorker({ storage, createWorker })` in a worker.

## TypeScript

TypeScript 5.9 or later. Starting with TypeScript 6, the compiler defaults the `types` option to `[]`: list the ambient types your project uses in `tsconfig.json`.

## License

Apache-2.0

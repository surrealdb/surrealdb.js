<br>

<p align="center">
    <img width=120 src="https://raw.githubusercontent.com/surrealdb/icons/main/surreal.svg" />
</p>

<h1 align="center">@surrealdb/effect</h1><br/>
<p align="center">Effect integration for the SurrealDB JavaScript SDK</p>

<br>

<p align="center">
    <a href="https://github.com/surrealdb/surrealdb.js"><img src="https://img.shields.io/badge/status-beta-ff00bb.svg?style=flat-square"></a>
    &nbsp;
    <a href="https://surrealdb.com/docs/sdk/javascript"><img src="https://img.shields.io/badge/docs-view-44cc11.svg?style=flat-square"></a>
    &nbsp;
    <a href="https://www.npmjs.com/package/@surrealdb/effect"><img src="https://img.shields.io/npm/v/@surrealdb/effect?style=flat-square"></a>
</p>

<p align="center">
    <a href="https://surrealdb.com/discord"><img src="https://img.shields.io/discord/902568124350599239?label=discord&style=flat-square&color=5a66f6"></a>
    &nbsp;
    <a href="https://twitter.com/surrealdb"><img src="https://img.shields.io/badge/twitter-follow_us-1d9bf0.svg?style=flat-square"></a>
    &nbsp;
    <a href="https://www.linkedin.com/company/surrealdb/"><img src="https://img.shields.io/badge/linkedin-connect_with_us-0a66c2.svg?style=flat-square"></a>
</p>

## Documentation

View the JavaScript SDK documentation [here](https://surrealdb.com/docs/sdk/javascript). Since this package wraps the SDK, everything it says about queries, sessions, transactions, and live queries applies here too. The Effect API is described below.

## What is this package?

**`@surrealdb/effect`** brings the [SurrealDB JavaScript SDK](https://www.npmjs.com/package/surrealdb) to [Effect](https://effect.website/). It works as an adapter that wraps the SDK with Effect primitives: run queries as an `Effect` that can be interrupted, timed out, and retried, and that fails with one typed error.

The package provides:

- **`SurrealClient` service** - a connection provided by a `Layer`, which connects when built and closes when released
- **Requests** - run any query builder as an `Effect`, and decode the result with an Effect `Schema`
- **Streams** - consume live queries, streamed results, imports, exports, and connection events as `Stream`s
- **Transactions** - interactive transactions that commit on success and cancel on failure or interruption
- **Typed errors** - a single `SurrealError`, which tells you what went wrong and whether a retry is safe
- **Value schemas** - Schemas for `RecordId`, `DateTime`, `Decimal`, and other SurrealQL types

Works in Node.js, Bun, Deno, and browsers. For embedded databases, see [Embedded databases](#embedded-databases).

## How to install

Install the package together with its peer dependencies, `surrealdb` and `effect`:

```sh
# using npm
npm i @surrealdb/effect surrealdb effect

# or using pnpm
pnpm i @surrealdb/effect surrealdb effect

# or using yarn
yarn add @surrealdb/effect surrealdb effect

# or using bun
bun add @surrealdb/effect surrealdb effect
```

You can now import the package into your project with:

```ts
import { SurrealClient, SurrealError } from "@surrealdb/effect";
```

## Getting started

The examples below show how to connect to SurrealDB, send queries, and handle errors.

### Connecting

Start by creating a layer. It connects, signs in, and selects a namespace and database when built, and closes the connection when released.

```ts
import { SurrealClient } from "@surrealdb/effect";
import { Effect, Redacted } from "effect";

// Connect to the specified instance
const Db = SurrealClient.layer("wss://my-instance.aws-euw1.surreal.cloud", {
    // Select a specific namespace / database
    connect: {
        namespace: "test",
        database: "test",
    },
    // Sign in, and sign in again on every reconnect
    auth: Effect.succeed({
        username: "root",
        password: Redacted.make("root"),
    }),
});
```

`connect` accepts the SDK's `ConnectOptions`, and `driver` accepts its `DriverOptions`. `auth` is an `Effect`, so credentials can come from a secrets service, and any field can be `Redacted`. It runs on connect and on every reconnect, or before each request with `authWhen: "request"`.

To fail at startup when the connection lacks a feature your program needs, list it in `requires`. The layer checks each feature against the engine and server version once connected:

```ts
import { Features } from "surrealdb";

const Db = SurrealClient.layer("ws://127.0.0.1:8000/rpc", {
    requires: [Features.LiveQueries, Features.Transactions],
});
```

To read the connection settings from configuration, use `layerConfig`:

```ts
import { Config } from "effect";

const Db = SurrealClient.layerConfig({
    url: Config.URL("SURREAL_URL"),
    namespace: Config.String("SURREAL_NS"),
    database: Config.String("SURREAL_DB"),
    username: Config.String("SURREAL_USER"),
    password: Config.Redacted("SURREAL_PASS"),
});
```

To reuse an existing `Surreal` client, wrap it with `layerFromClient(db)`. The client stays open when the layer is released.

### Sending queries

`request` takes a function that builds an SDK query, and runs it as an `Effect`. Every query builder and method is supported.

```ts
import { SurrealClient } from "@surrealdb/effect";
import { Effect, Schema } from "effect";
import { gte, RecordId, Table } from "surrealdb";

const Person = Schema.Struct({
    id: Schema.instanceOf(RecordId),
    name: Schema.String,
    age: Schema.Number,
});

const program = Effect.gen(function* () {
    // Select every adult in the person table
    const adults = yield* SurrealClient.request(
        (db) => db.select(new Table("person")).where(gte("age", 18)),
        { schema: Schema.Array(Person) },
    );

    // Run a SurrealQL query
    yield* SurrealClient.request((db) => db.query("UPDATE person SET active = true"));

    return adults;
});

// Provide the client, and run the program
const adults = await Effect.runPromise(program.pipe(Effect.provide(Db)));
```

When you pass a `schema`, the result is decoded with it, and a record that does not match fails the request. Without one, the result is `unknown`.

Each request runs in a tracing span named after the query, such as `surrealdb.select`, with the namespace and database as attributes. Query text and bindings are never recorded. Pass `{ span: "..." }` to choose the name yourself.

### Handling errors

Every operation fails with a `SurrealError`. Its `reason` describes what went wrong, and `isRetryable` tells you whether the operation is safe to repeat.

```ts
const program = SurrealClient.request((db) => db.select(new Table("person"))).pipe(
    // Retry only what is safe to repeat
    Effect.retry({ while: (error) => error.isRetryable, times: 3 }),
    // Handle what is left
    Effect.catchTag("SurrealError", (error) =>
        Effect.logError(`The query failed: ${error.reason._tag}`),
    ),
);
```

| `reason._tag` | Description | Retryable |
| --- | --- | --- |
| `ServerError` | The server returned an error. `kind` holds its kind (mostly `Internal` on SurrealDB 2.x), or `HTTP <status>` for a refused HTTP request | On a transaction conflict |
| `AuthenticationError` | A credential was refused (SurrealDB 3.0+), the layer's `auth` failed, or a session renewal failed | No |
| `ConnectionError` | The connection failed. `delivery` tells you whether the request was sent | If never sent |
| `TimeoutError` | The request timed out. `delivery` tells you whether the request was sent | If never sent |
| `ProtocolError` | The server sent a response the protocol does not allow | No |
| `UnsupportedError` | The engine or server version does not support the operation | No |
| `DecodeError` | A result did not match its schema | No |
| `ImportError` | One or more statements of an import failed | No |
| `ApiError` | A custom API returned an unsuccessful response | No |
| `LiveQueryError` | A live query failed, or a reader overflowed its buffer | No |

The original SDK error is available as the reason's `cause`. Programming mistakes, such as an invalid expression, are defects rather than failures.

The client never sends a request twice on its own. If the connection drops after a request was sent, it fails with `delivery: "outcome-unknown"`, since the server may have applied it, and you decide whether to repeat it. A request that fails before it was sent has `delivery: "never-sent"`, and is safe to retry.

### Transactions

`withTransaction` runs an Effect inside an interactive transaction. The transaction commits when the Effect succeeds, and is cancelled when it fails or is interrupted.

```ts
const a = new RecordId("account", "a");
const b = new RecordId("account", "b");

// Move 10 from one account to another
const transfer = SurrealClient.withTransaction(
    Effect.gen(function* () {
        yield* SurrealClient.request((tx) => tx.query("UPDATE $a SET balance -= 10", { a }));
        yield* SurrealClient.request((tx) => tx.query("UPDATE $b SET balance += 10", { b }));
    }),
).pipe(
    // A conflict with another transaction is safe to retry, in a new transaction
    Effect.retry({ while: (error) => error.isRetryable, times: 5 }),
);
```

Every request made while the transaction is open runs inside it, even from Effects defined earlier. Use `withoutTransaction(effect)` to run something outside of it.

Interactive transactions require a WebSocket or embedded connection, and SurrealDB 3.0 or later. Over HTTP, use `transaction([...])` to run a list of queries atomically in a single request.

### Subscribing to live queries

`live` turns a live query into a `Stream` of changes. The live query is killed when the stream ends or is interrupted.

```ts
import { Stream } from "effect";

const watch = SurrealClient.live((db) => db.live(new Table("person")), { schema: Person }).pipe(
    Stream.runForEach((change) => Effect.log(change.action, change.value.name)),
);
```

By default, changes are buffered without limit while the reader catches up. Use `buffer` to set a limit:

```ts
// Hold at most 256 changes, and fail rather than lose any
SurrealClient.live((db) => db.live(new Table("person")), {
    buffer: { capacity: 256, onOverflow: "error" },
});
```

After a reconnect, the SDK registers the live query again, but changes made in the meantime are not replayed. Use `resubscribe: "mark"` to receive a `RESUBSCRIBED` element at that point so you can reload the records, or `resubscribe: "fail"` to end the stream instead.

### Streaming results

`stream` returns the rows of a query as they arrive, rather than waiting for the full result:

```ts
const names = SurrealClient.stream((db) => db.select(new Table("person")).rows(), {
    schema: Person,
}).pipe(Stream.map((person) => person.name));
```

Imports and exports are streams too. `importSql` reports upload progress and ends when the import completes, and `exportSql` emits the export as it arrives, so large exports are never held in memory.

```ts
// Copy a database's export into a file
const file = Bun.file("backup.surql").writer();
const backup = SurrealClient.exportSql().pipe(
    Stream.runForEach((bytes) => Effect.sync(() => file.write(bytes))),
);

// Import a file, and log its progress
const restore = SurrealClient.importSql(Bun.file("backup.surql")).pipe(
    Stream.runForEach(({ loaded, total }) => Effect.log(`${loaded} of ${total} bytes`)),
);
```

### Sessions and authentication

`withSession` runs an Effect on a new, unauthenticated session, and closes the session afterwards. Pass `fork: true` to copy the current session's credentials, namespace, database, and variables instead.

```ts
// Act as a record user, on a session of its own
const asUser = SurrealClient.withSession(
    Effect.gen(function* () {
        yield* SurrealClient.signin({
            namespace: "test",
            database: "test",
            access: "user",
            variables: { email: "tobie@surrealdb.com", password: "secret" },
        });

        return yield* SurrealClient.request((db) => db.select(new Table("post")));
    }),
);
```

`signin`, `signup`, `authenticate`, `invalidate`, `use`, `set`, and `unset` modify the current session. A refused credential fails with an `AuthenticationError`, or with a `ServerError` on SurrealDB 2.x, which does not report the difference.

To monitor the connection, use `status`, a `Stream` of connection status changes, or `events`, a `Stream` of session and connection events. Failed session renewals are only reported through `events`.

### Cancelling queries and setting timeouts

Every request can be interrupted, which abandons the query. Use `Effect.timeout` to give up on a request, or on any larger operation:

```ts
// Give up after two seconds
const report = SurrealClient.request((db) => db.query("SELECT * FROM report")).pipe(
    Effect.timeout("2 seconds"),
);
```

Note that this only stops waiting: the server may still complete the query. A query's `.requestTimeout(ms)`, or the connection's `requestTimeout`, fails with a `TimeoutError` reason instead. Unlike the SDK, the layer includes time spent waiting for a connection in the timeout, so a request never waits longer than its limit. Pass `requestTimeoutIncludesWait: false` in `connect` to restore the SDK's behaviour.

### Embedded databases

To use an embedded database, pass the engines from [`@surrealdb/node`](https://www.npmjs.com/package/@surrealdb/node) or [`@surrealdb/wasm`](https://www.npmjs.com/package/@surrealdb/wasm) to the layer, alongside the SDK's remote engines:

```ts
import { createNodeEngines } from "@surrealdb/node";
import { createRemoteEngines } from "surrealdb";

const Db = SurrealClient.layer("mem://", {
    driver: {
        engines: {
            ...createRemoteEngines(),
            ...createNodeEngines(),
        },
    },
});
```

## Value schemas

`@surrealdb/effect/schema` provides Schemas for SurrealDB's value types. Values decode to the SDK's own classes, without losing precision.

```ts
import * as SurrealSchema from "@surrealdb/effect/schema";

const Event = Schema.Struct({
    // A record id of the event table, typed as RecordId<"event">
    id: SurrealSchema.RecordIdOf("event"),
    at: SurrealSchema.DateTime,
    lasts: SurrealSchema.Duration,
    ref: SurrealSchema.Uuid,
    price: SurrealSchema.Decimal,
});
```

## Package contents

| Area | Key exports |
| --- | --- |
| Service | `SurrealClient.SurrealClient` |
| Layers | `SurrealClient.layer()`, `SurrealClient.layerConfig()`, `SurrealClient.layerFromClient()` |
| Queries | `SurrealClient.request()`, `SurrealClient.stream()`, `SurrealClient.live()`, `SurrealClient.decode()` |
| Transactions | `SurrealClient.withTransaction()`, `SurrealClient.withoutTransaction()`, `SurrealClient.transaction()` |
| Sessions | `SurrealClient.withSession()`, `signin()`, `signup()`, `authenticate()`, `invalidate()`, `use()`, `set()`, `unset()` |
| Connection | `SurrealClient.status`, `SurrealClient.events`, `SurrealClient.importSql()`, `SurrealClient.exportSql()`, `SurrealClient.connectionRequest()` |
| Errors | `SurrealError.SurrealError` and its reasons, `SurrealError.fromSdk()` for wrapping your own SDK calls |
| Value schemas | `RecordId`, `RecordIdOf()`, `Table`, `DateTime`, `Duration`, `Uuid`, `Decimal` (from `@surrealdb/effect/schema`) |

## Requirements

- ES modules only (`import`), as Effect 4 does not support CommonJS (`require`)
- `effect` 4.1.5 or later, and `surrealdb` 2.3.0 or later
- TypeScript 5.8 or later

## Contributing

This package is part of the [surrealdb.js](https://github.com/surrealdb/surrealdb.js) monorepo. See the [main README](https://github.com/surrealdb/surrealdb.js/blob/main/README.md) for local setup, build commands, and contribution guidelines.

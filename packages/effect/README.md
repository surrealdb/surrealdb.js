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

View the JavaScript SDK documentation [here](https://surrealdb.com/docs/sdk/javascript). This package wraps the SDK, so what the documentation says about queries, sessions, transactions, and live queries applies here too. The Effect API is described below.

## What is this package?

**`@surrealdb/effect`** brings the SurrealDB JavaScript SDK to [Effect](https://effect.website). It wraps the [`surrealdb`](https://www.npmjs.com/package/surrealdb) client rather than replacing it: every call is the SDK call you already know, run as an `Effect` that can be interrupted, timed out, and retried, and that fails with one typed error.

The package provides:

- **`SurrealClient` service** - one client per connection, provided by a `Layer` that connects when it is built and closes when it is released
- **Requests** - run any query builder as an `Effect`, with the answer decoded by an Effect `Schema`
- **Streams** - live queries, streamed results, imports and exports, connection status, and session events as `Stream`s
- **Transactions** - interactive transactions that commit on success and cancel on failure or interruption
- **Typed errors** - one `SurrealError`, whose `reason` says what went wrong and whether it is safe to retry
- **Value schemas** - Schemas for `RecordId`, `DateTime`, `Decimal`, and the other SurrealQL types, from `@surrealdb/effect/schema`

Works wherever Effect and the SDK do: Node.js, Bun, Deno, and browsers. For embedded databases, pass an engine plugin to the client - see [Embedded databases](#embedded-databases).

## How to install

This package has peer dependencies on `surrealdb` and `effect`, so that your application holds a single copy of each. Install them:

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

In the example below you can see how to connect to SurrealDB with a layer, select records decoded by a schema, and run the program.

### Connecting

The first step is to create a layer for the client. The layer connects when it is built, signs in, selects a namespace and database, and closes the connection when it is released.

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

`connect` takes the SDK's `ConnectOptions`, and a `driver` option takes its `DriverOptions`, so every SDK option works here too. `auth` is an `Effect`, so credentials can come from a secrets service, and any of their fields, or of their record access `variables`, can be `Redacted`. It is worked out when connecting and on every reconnect, or with `authWhen: "request"`, for each request.

To stop at startup when the connection cannot do what the program needs, list those features in `requires`. The layer checks them once connected, against both the engine and the server's version, and fails with an `UnsupportedError` reason when one is missing:

```ts
const Db = SurrealClient.layer("ws://127.0.0.1:8000/rpc", {
    requires: [Features.LiveQueries, Features.Transactions],
});
```

To read the settings from configuration instead, use `layerConfig`:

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

If your application already has a `Surreal` client, wrap it with `layerFromClient(db)`. The layer then leaves the client open when it is released.

### Sending queries

`request` takes a function which builds an SDK query, and runs it as an `Effect`. Every query builder works, with all of its methods.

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

The answer is decoded by the `schema`, and a record which does not match it fails the request. Without a `schema`, the answer is `unknown`.

Each request runs in a span named after the query (`surrealdb.select`, `surrealdb.query`, and so on), with the namespace and database as attributes. Query text and bindings are never recorded. Pass `{ span: "..." }` to name the span yourself.

### Handling errors

Every operation fails with a `SurrealError`. Its `reason` says what went wrong, and its `isRetryable` says whether repeating the operation is safe.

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
| `ServerError` | The server answered with an error. `kind` is its kind (most are `Internal` on SurrealDB 2.x), or `HTTP <status>` when an HTTP endpoint refused the request | For a transaction conflict |
| `AuthenticationError` | A credential was refused (SurrealDB 3.0 and later), the layer's `auth` failed, or renewing the session failed | No |
| `ConnectionError` | The connection failed. `delivery` says whether the request was sent | When it was never sent |
| `TimeoutError` | A request's timeout ran out. `delivery` says whether the request was sent | When it was never sent |
| `ProtocolError` | The server answered with something the protocol does not allow | No |
| `UnsupportedError` | The engine or the server version cannot do this | No |
| `DecodeError` | An answer did not match its schema | No |
| `ImportError` | Statements of an import failed | No |
| `ApiError` | A custom API answered unsuccessfully | No |
| `LiveQueryError` | A live query failed, or a reader fell behind its buffer | No |

The SDK error is the reason's `cause`. Mistakes in the program itself, such as an invalid expression, are defects rather than failures.

The client never sends a request twice by itself. A request cut off by a dropped connection fails with `delivery: "outcome-unknown"`, because the server may have applied it, and you decide whether to repeat it. A request which timed out, or whose connection gave up, while it waited to be sent fails with `delivery: "never-sent"`, and is safe to repeat.

### Transactions

`withTransaction` runs an Effect in an interactive transaction. It commits when the Effect succeeds, and cancels when it fails or is interrupted.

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

Every request made while the transaction is open goes to the transaction, including those made by Effects defined before it began. Use `withoutTransaction(effect)` to run something outside it.

Interactive transactions need a WebSocket or embedded connection, and SurrealDB 3.0 or later. Over HTTP, use `transaction([...])` instead, which runs a list of queries together in one request.

### Subscribing to live queries

`live` runs a live query as a `Stream` of changes. Leaving or interrupting the stream kills the live query.

```ts
import { Stream } from "effect";

const watch = SurrealClient.live((db) => db.live(new Table("person")), { schema: Person }).pipe(
    Stream.runForEach((change) => Effect.log(change.action, change.value.name)),
);
```

A reader which is slower than the changes arrive holds every change it has not read. To bound that, use `buffer`:

```ts
// Hold at most 256 changes, and fail rather than lose any
SurrealClient.live((db) => db.live(new Table("person")), {
    buffer: { capacity: 256, onOverflow: "error" },
});
```

When the connection drops and comes back, the SDK registers the live query again, and changes made in between are not replayed. Use `resubscribe: "mark"` to receive a `RESUBSCRIBED` element at that point, so you can read the records again, or `resubscribe: "fail"` to end the stream instead.

### Streaming results

`stream` reads the rows of a query as they arrive, instead of waiting for the whole answer:

```ts
const names = SurrealClient.stream((db) => db.select(new Table("person")).rows(), {
    schema: Person,
}).pipe(Stream.map((person) => person.name));
```

Imports and exports are streams too. `importSql` reports the progress of the upload and ends when the import is done, and `exportSql` hands over the export as it arrives, so a large one is never held in memory.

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

`withSession` runs an Effect on a new session of the connection, and closes the session afterwards. A new session starts unauthenticated. Pass `fork: true` to copy the current session's credentials, namespace, database, and variables instead.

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

`signin`, `signup`, `authenticate`, `invalidate`, `use`, `set`, and `unset` change the current session. A refused credential fails with an `AuthenticationError`. SurrealDB 2.x does not say that an error is a refused credential, so there it fails with the `ServerError` the server reported.

To follow the connection, read `status`, a `Stream` of its status, or `events`, a `Stream` of the session's `auth` and `using` events and of the connection's errors. A failure to renew the session arrives only there.

### Cancelling queries and setting timeouts

Every request can be interrupted, and interrupting it abandons the query. Use `Effect.timeout` to give up on a request, or on any larger operation:

```ts
// Give up after two seconds
const report = SurrealClient.request((db) => db.query("SELECT * FROM report")).pipe(
    Effect.timeout("2 seconds"),
);
```

As with the SDK, this stops waiting, and nothing more: the server may carry on. A request's own `.requestTimeout(ms)`, or the connection's `requestTimeout`, fails with a `TimeoutError` reason instead. Unlike the SDK's default, the layer counts the wait for a connection as part of that time, for signing in and authenticating too, so a request never waits longer than its timeout. Pass `requestTimeoutIncludesWait: false` in `connect` to start the timeout only once the request is sent.

### Embedded databases

To use an embedded database, pass the engines of [`@surrealdb/node`](https://www.npmjs.com/package/@surrealdb/node) or [`@surrealdb/wasm`](https://www.npmjs.com/package/@surrealdb/wasm) to the layer, with the SDK's remote engines:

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

`@surrealdb/effect/schema` provides Schemas for the values SurrealDB answers with. They decode to the SDK's own classes, without losing precision.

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
| Errors | `SurrealError.SurrealError` and its reasons, `SurrealError.fromSdk()` for wrapping SDK calls of your own |
| Value schemas | `RecordId`, `RecordIdOf()`, `Table`, `DateTime`, `Duration`, `Uuid`, `Decimal` (from `@surrealdb/effect/schema`) |

## Requirements

- ES modules (`import`) - CommonJS (`require`) is not supported, as Effect 4 is ES modules only
- `effect` 4.1.5 or later, and `surrealdb` 2.3.0 or later (see `peerDependencies` in `package.json`)
- TypeScript 5.8 or later

## Contributing

This package is part of the [surrealdb.js](https://github.com/surrealdb/surrealdb.js) monorepo. See the [main README](https://github.com/surrealdb/surrealdb.js/blob/main/README.md) for local setup, build commands, and contribution guidelines.

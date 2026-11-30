# @surrealdb/effect

Effect support for the [SurrealDB JavaScript SDK](https://github.com/surrealdb/surrealdb.js). It wraps the `surrealdb` client rather than replacing it: every call is the 2.x call you know, run as an `Effect` that can be interrupted, timed out and retried, failing with one tagged `SurrealError`.

```sh
bun add @surrealdb/effect surrealdb effect
```

Requires `effect` 4.1.5 or later and `surrealdb` 2.3.0 or later. The package is ESM only, as Effect 4 is.

## Quick start

```ts
import { SurrealClient } from "@surrealdb/effect";
import { Config, Effect, Schema } from "effect";
import { gte, RecordId, Table } from "surrealdb";

const Person = Schema.Struct({
    id: Schema.instanceOf(RecordId),
    name: Schema.String,
    age: Schema.Number,
});

// Connects when the layer is built, closes when its scope ends
const Db = SurrealClient.layerConfig({
    url: Config.URL("SURREAL_URL"),
    namespace: Config.String("SURREAL_NS"),
    database: Config.String("SURREAL_DB"),
    username: Config.String("SURREAL_USER"),
    password: Config.Redacted("SURREAL_PASS"),
});

const program = Effect.gen(function* () {
    // Any 2.x builder, decoded by a schema
    const adults = yield* SurrealClient.request(
        (db) => db.select(new Table("person")).where(gte("age", 18)),
        { schema: Schema.Array(Person) },
    );

    yield* Effect.log(`${adults.length} adults`);
}).pipe(Effect.timeout("5 seconds"));

Effect.runPromise(program.pipe(Effect.provide(Db)));
```

## The service and its layers

`SurrealClient.SurrealClient` is one service: a 2.x connection, and the session calls run on.

| Layer | Use |
| --- | --- |
| `layer(url, options)` | Connects on build and closes on release. `driver` and `connect` take the 2.x `DriverOptions` and `ConnectOptions` as they are. `auth` is an Effect returning any 2.x credential, with string fields optionally `Redacted`; 2.x asks it on connect, on every reconnect, and with `authWhen: "request"` for each request. |
| `layerConfig(config, { driver })` | The same, with its settings read from `Config`. Engines are code, so they are passed separately. |
| `layerFromClient(db)` | Wraps a 2.x client you already have, and does not close it. |

The layers always set `reconnect.resendPending` to `false`, so a call cut off by a dropped connection fails rather than being sent twice.

To use an embedded engine, pass its engines with the remote ones:

```ts
import { createNodeEngines } from "@surrealdb/node";
import { createRemoteEngines } from "surrealdb";

SurrealClient.layer("mem://", {
    driver: { engines: { ...createRemoteEngines(), ...createNodeEngines() } },
});
```

## Operations

| Operation | Answers | Notes |
| --- | --- | --- |
| `request(f, { schema, span })` | `Effect<unknown>`, or the schema's type | Runs any 2.x call. `f` is given a `withSignal()` view, so interruption abandons the call, and the builder is made again on each run, so `Effect.retry` sends it again. |
| `stream(f, { schema })` | `Stream<unknown>`, or the schema's type | `.rows()`, `.statements()` or `.stream()` of a builder. Leaving the Stream abandons the query. |
| `live(f, { schema, buffer, resubscribe })` | `Stream<LiveChange>` | A live query. Leaving or interrupting the Stream kills it on the server; a `KILLED` notification ends it. `buffer` bounds memory for a slow reader, dropping the oldest or failing; `resubscribe: "mark"` adds a `RESUBSCRIBED` element when a reconnect may have missed changes, `"fail"` ends the Stream instead. |
| `decode(schema)` | | Decodes any `Effect<unknown>`. |
| `withTransaction(body)` | | An interactive transaction; see below. |
| `transaction(queries)` | `Effect<ReadonlyArray<unknown>>` | Queries in one request, applied together. Works over HTTP. |
| `signin`, `signup`, `authenticate`, `invalidate`, `use`, `set`, `unset` | | Change the session. They run to their end even when interrupted, as 2.x leaves them out of `withSignal`. |
| `withSession(body, { fork })` | | Runs `body` on a new session, then closes it. A new session is unauthenticated; `fork: true` copies the current one's credentials, namespace, database and variables. |
| `status` | `Stream<ConnectionStatus>` | The current status, then each change. |
| `events` | `Stream<SurrealEvent>` | The session's `auth` and `using` events, and the connection's `error` events, including failed token renewals. |
| `importSql(input)` | `Stream<TransferProgress>` | Imports SurrealQL, reporting the upload's progress; ends when the import is done. |
| `exportSql(options)` | `Stream<Uint8Array>` | The export's bytes as they arrive, so a large export is never held whole. |
| `connectionRequest(f)` | What 2.x answers | Other calls on the connection, such as `health()` and `version()`. |

Without a schema, what the database answers is `unknown`: give a schema to have it checked and typed.

Each call runs in a span named `surrealdb.<operation>` (`surrealdb.select`, `surrealdb.query`, ...) with the namespace and database as attributes. Query text and bindings are never recorded.

### Transactions

```ts
const transfer = SurrealClient.withTransaction(
    Effect.gen(function* () {
        yield* SurrealClient.request((tx) => tx.query("UPDATE $a SET balance -= 10", { a }));
        yield* SurrealClient.request((tx) => tx.query("UPDATE $b SET balance += 10", { b }));
    }),
).pipe(Effect.retry({ while: (error) => error.isRetryable, times: 5 }));
```

- Every `request`, `stream` and `live` made while the body runs goes to the transaction, including an Effect defined before it began.
- It commits when the body succeeds, uninterruptibly, and cancels when the body fails or is interrupted.
- Retrying is `Effect.retry`: a transaction conflict is retryable, and each attempt is a new transaction.
- A call from a fiber or context which outlives the transaction, a session call inside it, and a nested transaction are defects. `withoutTransaction(effect)` runs work outside it.
- It needs a WebSocket or embedded engine and SurrealDB 3.0 or later. Elsewhere it fails with reason `UnsupportedError` before anything is sent.

## Schemas for SurrealDB values

`@surrealdb/effect/schema` has Schemas for the values SurrealDB answers with, which decode to the SDK's own classes, without loss of precision:

```ts
import * as SurrealSchema from "@surrealdb/effect/schema";

const Event = Schema.Struct({
    id: SurrealSchema.RecordIdOf("event"), // a RecordId<"event">; another table fails to decode
    at: SurrealSchema.DateTime,
    lasts: SurrealSchema.Duration,
    ref: SurrealSchema.Uuid,
    price: SurrealSchema.Decimal,
});
```

`RecordId`, `Table`, `DateTime`, `Duration`, `Uuid` and `Decimal` are there too.

## Errors

Every failure is a `SurrealError`, whose `reason` says what happened, and whose `isRetryable` says whether repeating it is safe. The 2.x error is the reason's `cause`.

| `reason._tag` | When | `isRetryable` |
| --- | --- | --- |
| `ServerError` | The server answered with an error; `kind` is its kind, or `HTTP <status>` when an HTTP endpoint refused the request | For a transaction conflict |
| `AuthenticationError` | A credential was refused (`refused`), the layer's `auth` failed (`resolver`), or a token renewal failed (`renewal`) | No |
| `ConnectionError` | The connection failed; `delivery` says whether the request was sent | When it was never sent |
| `TimeoutError` | A builder's or the connection's `requestTimeout` ran out | When it was never sent |
| `ProtocolError` | The server answered with something the protocol does not allow | No |
| `UnsupportedError` | The engine or server version cannot do this | No |
| `DecodeError` | An answer did not match a schema | No |
| `ImportError` | Statements of an import failed | No |
| `ApiError` | A user-defined API answered unsuccessfully | No |
| `LiveQueryError` | A live query failed, or a bounded reader fell behind (`capacity`) | No |

Programming errors are defects: an invalid expression, a value which cannot be encoded, transaction misuse, and anything that is not a SurrealDB error.

## License

Apache-2.0

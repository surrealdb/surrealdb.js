# Migrating from 2.x to 3.0

3.0 is a proposal on a fork. It is not a SurrealDB release.

3.0 has two ways in. Both run the same client:

- **The Effect API** (`surrealdb`). Every operation returns an `Effect` or a `Stream`, the client is a service, and you connect by building a layer.
- **The Promise facade** (`surrealdb/promise`). The same operations return native Promises and async iterables. Each Promise's type names the errors it can reject with. A rejection is the same error instance the core fails with, so `instanceof` and `_tag` both work.

The entries are `surrealdb` and `surrealdb/promise`, beside `surrealdb/schema` and `surrealdb/testing`; the 2.x API is gone. Each example in this guide is compiled by `packages/tests/surrealdb/typecheck/promise/migrating.ts`, under the same heading.

This guide maps every 2.x call in [`v3/PARITY.md`](v3/PARITY.md): each function, method and option. The types, which have no call, and the test files have their rows there.

The **Status** column is the row's status in [`v3/PARITY.md`](v3/PARITY.md):

- `done`: the 3.0 form exists and is proved.
- `todo`: the form shown is the one 3.0 means to have, or the work is not built yet ("not yet in 3.0").
- `removed`: the 2.x call has no 3.0 counterpart, and the reason is given.

## What changes everywhere

| 2.x | 3.0 |
| --- | --- |
| A builder you `await`, such as `db.select(t).where(...).limit(5)` | No builders and no thenables (decision 9). Options go in an object. A clause the options do not have is written in SurrealQL with `surql`, and run with `query` or `execute` |
| `select<T>()`, `.as(schema)` | `decoder` in the options: an Effect Schema or any Standard Schema. With no decoder the answer is `unknown` (decision 10) |
| A thrown `ServerError` subclass | A tagged error with a `Surreal` prefix. In the Effect API it is in the error channel, so `Effect.catchTag` handles it. In the facade the Promise rejects with it, and `Failures<typeof p>` names every tag |
| Plain strings for namespace, database, access, tokens and live ids | Brands: `Namespace("app")`, `Database("main")`, `AccessName(...)`, `AccessToken(Redacted.make(...))`, `LiveQueryId(...)` (decision 29) |
| A password as a string | `Redacted.make("...")`, so that it never prints |
| An operation the engine cannot do throws `UnsupportedFeatureError` | A capability. Over HTTP, `live`, `queryRows`, `withTransaction` and `newSession` do not compile (decision 30) |
| `.signal(abort)` | Effect: interruption. Facade: `{ signal }` in any call's options |
| `.requestTimeout(ms)` | The layer's `requestTimeout`, which fails with `SurrealTimeoutError` and says whether the call was sent. Effect: `Effect.timeout` around a call. Facade: `{ timeout }` in any call's options |
| A call written to a socket that dropped is sent again | It fails with `SurrealCallTerminatedError` and is never repeated (decision 17). Repeat a read with `Effect.retry` |
| An HTTP call answered 503 is sent once more | It is never sent again: it may have run. It fails with `SurrealHttpError`, whose `retryAfter` is the wait the server's `Retry-After` header named, when it named one. Wait that long in your own `Effect.retry` if the call is safe to repeat |
| A streamed query over WebSocket has no deadline | It is under the request timeout, as every other call is |
| A call made before the connection is ready waits for it | With `startup: "background"`, a start that fails because the connection never became ready fails `startup`, and every later call fails with `SurrealConnectionUnavailableError` of reason `startup-failed`; nothing more is sent |
| Authenticating as another identity keeps the earlier refresh token | It lets go of it: a restore after a reconnect uses the new identity's token and spends nothing of the old one |

## Connecting

```ts
// Effect
const layer = Surreal.layerWebSocket("ws://127.0.0.1:8000/rpc", {
    namespace: Namespace("app"),
    database: Database("main"),
    auth: Auth.provider(Effect.succeed({ username: "root", password: Redacted.make("root") })),
    reconnect: Schedule.exponential("1 second"),
});
program.pipe(Effect.provide(layer));

// Promise
await using db = await SurrealClient.connect("ws://127.0.0.1:8000/rpc", {
    namespace: Namespace("app"),
    database: Database("main"),
    auth: () => ({ username: "root", password: Redacted.make("root") }),
});
```

An address is typed by its scheme (decision 34). A `string` from configuration goes through `isWebSocketUrl` or `isHttpUrl` first. An option the URL form does not have, such as the heartbeat, is set on the transport's layer, and the facade's layer form takes that layer:

```ts
SurrealClient.connect(
    Layer.provideMerge(
        Surreal.layer({ namespace: Namespace("app") }),
        WebSocketTransport.layer("ws://127.0.0.1:8000/rpc", {
            heartbeat: { interval: 30_000, timeout: 10_000 },
        }),
    ),
);
```

| 2.x | Effect API | Promise facade | Status |
| --- | --- | --- | --- |
| `new Surreal()` then `connect(url, options)` | Build `Surreal.layerWebSocket(url, config)` or `Surreal.layerHttp(url, config)`, or `Surreal.layer(config)` over a transport's layer. Give the address with its `/rpc` path for now: 2.2.2 appended it, and decision 34 as ruled keeps that, but 3.0 does not append it yet, and an address without it does not connect | `SurrealClient.connect(url, options)`, or `SurrealClient.connect(layer)`, with the same address | todo |
| `Surreal#close` | Close the scope the layer was built in, for example the end of `Effect.provide` | `db.close()`, or `await using db` | done |
| `Surreal#ready` | With the default `startup: "connected"`, the layer is built once the first connection is ready | `connect` resolves once the first connection is ready | todo |
| `Surreal#status` | `db.status.current`; `db.status.changes` to watch. It cannot be set (decision 35) | `db.status()`; `db.statusChanges()` to watch | done |
| `Surreal#isConnected` | `db.status.current`, compared with `"connected"` | `(await db.status()) === "connected"` | todo |
| `Surreal#subscribe` (`connecting`, `connected`, `reconnecting`, `disconnected`, `error`) | `Stream.runForEach(db.status.changes, ...)` | `for await (const status of db.statusChanges())` | todo |
| `Surreal#health` | `db.health` | `db.health()` | done |
| `Surreal#version` | `db.version` | `db.version()` | done |
| `Surreal#isFeatureSupported` | Not yet in 3.0. A feature the server's version lacks fails with `SurrealUnsupportedFeatureError` | Same | todo |
| `Surreal#import`, `SurrealRequestScope#import` | Not yet in 3.0 | Not yet in 3.0 | todo |
| `Surreal#export`, `SurrealRequestScope#export` | Not yet in 3.0 | Not yet in 3.0 | todo |
| `Surreal#exportModel`, `SurrealRequestScope#exportModel` | Not yet in 3.0 | Not yet in 3.0 | todo |
| `createRemoteEngines` | Removed: a transport is a layer chosen in code (decision 15) | The URL form chooses it by the scheme | removed |
| `@surrealdb/node.createNodeEngines` | `Layer.provideMerge(Surreal.layer(config), NodeEngine.layer({ storage }))`, from `@surrealdb/node` | `SurrealClient.connect` of that layer | done |
| `@surrealdb/node.engineVersion` | `NodeEngine.version` | `db.runEffect(NodeEngine.version)` | done |
| `@surrealdb/wasm.createWasmEngines` | `WasmEngine.layerLocal({ storage })`, under `Surreal.layer(config)` | `SurrealClient.connect` of that layer | done |
| `@surrealdb/wasm.createWasmWorkerEngines` | `WasmEngine.layerWorker({ storage, createWorker })`, under `Surreal.layer(config)` | `SurrealClient.connect` of that layer | done |
| `@surrealdb/node.NodeEngine`, `@surrealdb/wasm.WebAssemblyEngine` | Removed: an engine is a transport layer | Removed | removed |

### Connection options

| 2.x | Effect API | Promise facade | Status |
| --- | --- | --- | --- |
| `ConnectOptions.namespace`, `ConnectOptions.database` | `namespace: Namespace(...)`, `database: Database(...)` in the layer's config | The same, in `connect`'s options | todo |
| `ConnectOptions.authentication` | `auth: Auth.provider(effect)` or `auth: Auth.token(token)`. A provider is asked again after every reconnect, so it must be safe to repeat | `auth`, which also takes a function that returns credentials or a Promise of them | todo |
| `ConnectOptions.reconnect`, `ReconnectOptions.enabled` | `reconnect`, a `Schedule`. `Schedule.recurs(0)` does not reconnect. HTTP has no reconnect, and the option does not compile there | The same, in `connect`'s options | done |
| `ConnectOptions.reconnect` under `Surreal.layer` | `Surreal.layer(config)` takes no `reconnect`: the transport's layer reconnects, so give the schedule to `WebSocketTransport.layer(url, { reconnect })`, or use `Surreal.layerWebSocket` | `connect` of a layer built so | done |
| `ReconnectOptions.attempts` | `Schedule.recurs(n)` | The same | done |
| `ReconnectOptions.retryDelay`, `retryDelayMultiplier` | `Schedule.exponential(base, factor)` | The same | done |
| `ReconnectOptions.retryDelayMax` | `Schedule.modifyDelay` | The same | done |
| `ReconnectOptions.retryDelayJitter` | `Schedule.jittered` | The same | done |
| `ReconnectOptions.catch` | The schedule's input is the attempt's failure; `Schedule.while` decides | The same | done |
| `ConnectOptions.requestTimeout` | `requestTimeout` in the layer's config: `SurrealTimeoutError`, with `sent` | The same; a call's own `timeout` abandons the call and rejects with a `DOMException` named `TimeoutError` | todo |
| `ConnectOptions.pingInterval`, `pongTimeout`, `DriverOptions.pingInterval`, `pongTimeout` | `heartbeat: { interval, timeout }` in `WebSocketTransport.layer`'s options | The layer form of `connect` | todo |
| `ConnectOptions.versionCheck` | `checkVersion` in the transport's options | The layer form of `connect` | todo |
| `ConnectOptions.invalidateOnExpiry`, `ConnectOptions.expiryMargin` | Not yet in 3.0 | Not yet in 3.0 | todo |
| `ConnectOptions.retry`, `RetryOptions.*` | `Effect.retry` around the call, with a `Schedule`. A conflict is repeated for an atomic unit only: `retryConflicts` (decision 37) | `retryConflicts` on `transaction` and `withTransaction`; a loop of the caller's own otherwise | todo |
| `DriverOptions.websocketImpl` | `dial` in `WebSocketTransport.layer`'s options | The layer form of `connect` | todo |
| `DriverOptions.fetchImpl`, `FetchOptions.*` | `fetch` in `HttpTransport.layer`'s options. Your own `fetch` sets what it needs on each request | The layer form of `connect` | done for `FetchOptions`, todo for `fetchImpl` |
| `DriverOptions.codecs`, `codecOptions`, `shaped` | `codecs` in the transport's options | The layer form of `connect` | todo |
| `DriverOptions.streaming` | `queryRows`, which needs `Capability.Streaming` | `queryRows` | todo |
| `DriverOptions.engines`, `DriverOptions.fetchOptions` | A transport's layer, chosen in code | The same | todo |

## Sessions and authentication

| 2.x | Effect API | Promise facade | Status |
| --- | --- | --- | --- |
| `Surreal#newSession` | `db.newSession(options)`, in a `Scope`; needs `Capability.Sessions` | `await db.newSession(options)`, closed with `close()` or `await using` | done |
| `Surreal#closeSession`, `SurrealSession#closeSession` | Leave the scope `newSession` ran in. A later call fails with `SurrealUsageError`, reason `session-closed` | `session.close()` | done |
| `SurrealSession#Symbol.asyncDispose` | Leaving the scope | `await using session = await db.newSession()` | todo |
| `Surreal#sessions` | Not yet in 3.0 | Not yet in 3.0 | todo |
| `SurrealSession#forkSession` | Not yet in 3.0 | Not yet in 3.0 | todo |
| `SurrealSession.of` | Not yet in 3.0 | Not yet in 3.0 | todo |
| `SurrealSession#use` | `session.use({ namespace, database })` | `await session.use({ namespace, database })` | done |
| `SurrealSession#namespace`, `SurrealSession#database` | Not yet in 3.0 as a property; `query("RETURN session::ns()")` | The same | todo |
| `SurrealSession#set`, `SurrealSession#unset` | `session.set(name, value)`, `session.unset(name)` | `await session.set(name, value)`, `await session.unset(name)` | done |
| `SurrealSession#parameters` | Not yet in 3.0 | Not yet in 3.0 | todo |
| `SurrealSession#signin`, `SurrealSession#signup` | `session.signin(credentials)`, answering `Tokens` that are `Redacted` | `await session.signin(credentials)` | done |
| `SurrealSession#authenticate` | `session.authenticate(AccessToken(...))` | `await session.authenticate(token)` | done |
| `SurrealSession#authenticate(tokens)`, which exchanged a refresh token and answered `Tokens` | Not yet in 3.0: `authenticate` takes an `AccessToken` only | Same | todo |
| `SurrealSession#invalidate` | `session.invalidate` | `await session.invalidate()` | done |
| `SurrealSession#accessToken`, `SurrealSession#isValid`, `SurrealSession#session` | Not yet in 3.0 | Not yet in 3.0 | todo |
| `SurrealSession#revoke`, `SurrealSession#reset` | Not yet in 3.0 | Not yet in 3.0 | todo |
| `SurrealSession#subscribe` | Not yet in 3.0 | Not yet in 3.0 | todo |
| `SurrealSession#withSignal`, `SurrealRequestScope#withSignal` | Interruption | `{ signal }` on each call | todo |
| `SurrealQueryable#auth` | Not yet in 3.0 | Not yet in 3.0 | todo |

```ts
// Effect
Effect.scoped(
    Effect.gen(function* () {
        const db = yield* Surreal;
        const other = yield* db.newSession({ database: Database("b") });
        yield* other.set("tenant", "b");
        return yield* other.query("RETURN $tenant");
    }),
);

// Promise
await using other = await db.newSession({ namespace: Namespace("app"), database: Database("b") });
await other.set("tenant", "b");
await other.query("RETURN $tenant");
```

## Queries and records

```ts
// Effect
const db = yield* Surreal;
const all = yield* db.select(person, { decoder: Schema.Array(Person) });
const one = yield* db.create(new RecordId("person", "ada"), {
    content: { name: "Ada" },
    decoder: Person,
});

// Promise
const all = await db.select(person, { decoder: Schema.Array(Person) });
const one = await db.create(new RecordId("person", "ada"), {
    content: { name: "Ada" },
    decoder: Person,
});
```

| 2.x | Effect API | Promise facade | Status |
| --- | --- | --- | --- |
| `SurrealQueryable#query` | `db.query(text, { bindings, decoder })`: one answer per statement. The text is a string or a `BoundQuery`. The list form is kept by decision 9 as ruled, and not built yet: until then join several `BoundQuery`s with `append`, or send them as `db.transaction([...])` | `await db.query(text, { bindings, decoder })` | done |
| A typed query | `db.execute(statement, ...args)`, for a `statement({ text, bind, decode, classify })` (decision 11) | `await db.execute(statement, [args])`: the arguments are a tuple, so that the options can follow | done |
| `SurrealQueryable#select` | `db.select(what, { decoder })` | `await db.select(what, { decoder })` | done |
| `SurrealQueryable#create` | `db.create(what, { content, decoder })` | `await db.create(what, { content, decoder })` | done |
| `SurrealQueryable#insert` | `db.insert(into, { content, decoder })` | `await db.insert(into, { content, decoder })` | done |
| `SurrealQueryable#update` | `db.update(what, { content, decoder })` | `await db.update(what, { content, decoder })` | done |
| `SurrealQueryable#upsert` | `db.upsert(what, { content, decoder })` | `await db.upsert(what, { content, decoder })` | done |
| `SurrealQueryable#delete` | `db.delete(what, { decoder })`: answers what it deleted, as 2.x does; `output` asks for another answer | `await db.delete(what, { decoder })` | done |
| `SurrealQueryable#relate` | `db.relate(from, edge, to, { content, decoder })`, one `RecordId` on each side. 2.x's lists of `from` and `to` are kept by decision 9 as ruled, and not built yet: until then one `relate` for each pair, or a `RELATE` written with `surql` | `await db.relate(from, edge, to, { content, decoder })` | done |
| `SurrealQueryable#run` | `db.run(name, args, { decoder })`. A name that is not a function's fails with `SurrealEncodeError` before anything is sent | `await db.run(name, args, { decoder })` | done |
| `SurrealQueryable#run(name, version, args)` | Not yet in 3.0: `run` calls a function with no version | Same | todo |
| `SurrealQueryable#api`, `SurrealApi#*` (`header`, `invoke`, `get`, `post`, `put`, `delete`, `patch`, `trace`) | Not yet in 3.0 | Not yet in 3.0 | todo |
| `SurrealQueryable#gql` | Not yet in 3.0 | Not yet in 3.0 | todo |
| `SurrealSession#pgsql`, `SurrealSession#mysql` | Not yet in 3.0 | Not yet in 3.0 | todo |

### Builder methods

Every 2.x builder is a `DispatchedPromise`. In 3.0 the call itself returns an `Effect`, or a Promise in the facade, and a builder's chain becomes options or SurrealQL:

```ts
// Effect
const [adults] = yield* db.query(
    surql`SELECT name FROM person WHERE age >= ${18} ORDER BY name LIMIT ${10}`,
    { decoder: Schema.Tuple([Schema.Array(Schema.Struct({ name: Schema.String }))]) },
);

// Promise
const [adults] = await db.query(
    surql`SELECT name FROM person WHERE age >= ${18} ORDER BY name LIMIT ${10}`,
    { decoder: Schema.Tuple([Schema.Array(Schema.Struct({ name: Schema.String }))]) },
);
```

Each value in `surql` is a binding, never text.

The builders are `SelectPromise`, `CreatePromise`, `InsertPromise`, `UpdatePromise`, `UpsertPromise`, `DeletePromise`, `RelatePromise`, `RunPromise`, `Query`, `AuthPromise`, `ApiPromise`, `ExportPromise`, `ExportModelPromise`, `ImportPromise` and `ManagedLivePromise`. Each 2.x member below is mapped once, for every builder that has it. Most clauses are options of the record operation; what is not built yet says so, and each member's state is its row of `v3/PARITY.md`.

| 2.x member | Builders | Effect API | Promise facade |
| --- | --- | --- | --- |
| `then`, `catch`, `finally`, `Symbol.species`, `Symbol.toStringTag` | `DispatchedPromise` | Removed: an operation returns an `Effect` (decision 9) | The method returns a native Promise |
| `as` | every builder but `ManagedLive` | Removed on purpose (decision 30): a call runs as its session. Another identity is another session (`newSession` or `fork`, then `signin`), or over HTTP a client of its own with that identity's `auth` | The same |
| `json` | every builder that has it | `jsonify(answer)`, re-exported by `surrealdb` | The same |
| `signal` | every builder but `ManagedLive` | Interruption | `{ signal }` |
| `requestTimeout`, `timeout` | `requestTimeout` on every builder but `ManagedLive`; `timeout` on the record builders | `timeout`, SurrealQL's `TIMEOUT`, is `serverTimeout`, a `Duration`, in the options of each record operation. A longer limit, or none, for some calls is ruled as `Surreal.withRequestTimeout` (decision 19) and not yet built: until then the layer's `requestTimeout` limits every call, and `Effect.timeout` can only shorten it | `{ timeout }`, and `serverTimeout` in the options |
| `retry` | `Create`, `Delete`, `Insert`, `Relate`, `Run`, `Update`, `Upsert`, `Query` | `Effect.retry` around the call. A written call is never sent again by the SDK (decision 17) | A loop of the caller's own |
| `content` | `Create`, `Update`, `Upsert` | `content` in the options | `content` in the options |
| `merge`, `replace`, `patch` | `Create` (`patch`), `Update`, `Upsert` | `merge`, `replace` or `patch` in the options, as `content` is: one way of writing a record, so two of them do not compile | The same |
| `where`, `fields`, `value`, `start`, `limit`, `fetch` | `Select`; `where` also on `Update` and `Upsert`; `where`, `fields`, `value` and `fetch` also on `ManagedLive` | Options of `select`: `where` a `BoundQuery` made with `surql`, the others plain values; `where` in the options of `update` and `upsert`; `live`'s `where`, `select` (`{ fields }` or `{ value }`) and `fetch` | The same |
| `output` | `Create`, `Delete`, `Insert`, `Relate`, `Update`, `Upsert` | `output` in the options: `"none"`, `"null"`, `"diff"`, `"before"` or `"after"`. `delete` answers what it deleted by default, as 2.x does | The same |
| `version` | `Create`, `Delete`, `Insert`, `Relate`, `Select` | `version`, a `DateTime`, in the options of `select`, `create` and `insert`. `delete` and `relate` have no `VERSION` clause, and the option does not compile there | The same |
| `relation`, `ignore` | `Insert` | `relation: true` or `ignore: true` in the options of `insert` | The same |
| `unique` | `Relate` | Removed: in 2.2.2 it had no effect (`v3/DEFECTS.md` D38). Enforce uniqueness with a unique index in SurrealQL; the option does not compile | The same |
| `args`, `returns` | `Run` | `run(name, args, { decoder })` | The same |
| `diff` | `ManagedLive` | `LIVE SELECT DIFF` through `query`; `live` gives whole records | The same |
| `compile` | every builder that has it | `surql` builds a `BoundQuery` that holds the text and its bindings | The same |
| `rows`, `stream` | the record builders, `Run`, `Auth`, `Api` | Not yet in 3.0 on a record operation: `queryRows(text, { decoder })` or `queryStream(text)` on the statement's text, under `Capability.Streaming` | `for await (const row of db.queryRows(text))` |
| `rows` | `Query` | `queryRows(query, { decoder })`, a `Stream` of rows; under `Capability.Streaming` | `for await (const row of db.queryRows(query))` |
| `header`, `query`, `request`, `response`, `value` | `Api` | Not yet in 3.0 | Not yet in 3.0 |
| `raw`, `progress` | `Export`, `ExportModel`, `Import` | Not yet in 3.0 | Not yet in 3.0 |
| `inner`, `trace`, `collect`, `statements`, `dispatch` | `Query` | Not yet in 3.0 | Not yet in 3.0 |
| `stream` | `Query` | `queryStream(query)`, a `Stream` of every statement's chunks; under `Capability.Streaming` | `for await (const chunk of db.queryStream(query))` |
| `responses` | `Query` | `queryAnswers(query)`: one answer per statement, a failed one in its place | `await db.queryAnswers(query)` |
| `next`, `return`, `throw`, `Symbol.asyncIterator`, `Symbol.asyncDispose` | `StreamView` | An Effect `Stream` | An async iterable: leaving the loop ends the stream |

## Transactions

```ts
// Effect
yield* db.withTransaction(
    (tx) =>
        Effect.gen(function* () {
            yield* tx.create(new RecordId("account", "a"), { content: { balance: 10 } });
            yield* tx.create(new RecordId("account", "b"), { content: { balance: 0 } });
            return "moved";
        }),
    { retryConflicts: Schedule.recurs(3) },
);

// Promise
await db.withTransaction(
    async (tx) => {
        await tx.create(new RecordId("account", "a"), { content: { balance: 10 } });
        await tx.create(new RecordId("account", "b"), { content: { balance: 0 } });
        return "moved";
    },
    { retryConflicts: Schedule.recurs(3) },
);
```

With `retryConflicts`, the body runs again in a new transaction. Set it only for a body that is safe to run twice (decision 37).

| 2.x | Effect API | Promise facade | Status |
| --- | --- | --- | --- |
| `SurrealSession#beginTransaction`, `SurrealRequestScope#beginTransaction` | `withTransaction(body, { retryConflicts })`. The handle cannot leave the body, and a call on it after the body ends fails with `SurrealUsageError` (decision 33) | `withTransaction(async (tx, signal) => ..., options)` | done for the session |
| `SurrealTransaction#commit` | Removed: the transaction commits when the body succeeds | Removed: it commits when the body's Promise resolves | removed |
| `SurrealTransaction#cancel` | Removed: the transaction is cancelled when the body fails or is interrupted | Removed: it is cancelled when the body's Promise rejects or the call is aborted | removed |
| `SurrealTransaction#withSignal`, `TransactionOptions.signal` | Removed: interruption | `{ signal }` | removed |
| `SurrealSession#transaction`, `SurrealRequestScope#transaction` | `transaction(queries, { retryConflicts })`: one request wrapped in `BEGIN` and `COMMIT`, which works over HTTP | `await db.transaction(queries, options)` | done for the session |
| `TransactionOptions.retry` | `retryConflicts`, a `Schedule` of conflicts | The same | done |
| `TransactionOptions.requestTimeout`, `TransactionOptions.as` | Not yet in 3.0 | Not yet in 3.0 | todo |
| `isRetryableConflict` | `isTransactionConflict` | `isTransactionConflict` | done |

## Live queries

```ts
// Effect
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

// Promise
await using live = await db.live(person, { decoder: Person, restart: true });
for await (const event of live) {
    if (event.action === "GAP") continue;
    if (event.value.name === "stop") break;
}
```

| 2.x | Effect API | Promise facade | Status |
| --- | --- | --- | --- |
| `SurrealQueryable#live` | `live(what, { decoder, buffer, restart })`, in a `Scope`; needs `Capability.Live` | `await db.live(what, options)`, a `LiveSubscription` | done |
| `SurrealQueryable#liveOf` | `liveOf(LiveQueryId(...), options)`; never restarted | `await db.liveOf(id, options)` | done |
| `LiveSubscription#Symbol.asyncIterator`, and the same of `Managed…` and `Unmanaged…` | `handle.events`, a `Stream` of `LiveEvent` | `for await (const event of live)` | done |
| `LiveSubscription#id`, and the same of `Managed…` and `Unmanaged…` | `handle.id.current`; `handle.id.changes` to watch | `live.id()`; `live.ids()` to watch | done |
| `LiveSubscription#kill`, and the same of `Managed…` and `Unmanaged…` | Removed: leaving the scope sends `KILL` once, with a time limit | `live.kill()`, the end of a loop over it, `await using`, or the abort of the `signal` given to `live` | removed |
| `LiveSubscription#subscribe` | Removed: `Stream.runForEach(handle.events, ...)` | A loop over the subscription | removed |
| `LiveSubscription#isAlive`, and the same of `Managed…` and `Unmanaged…` | Removed: the stream's end says that the query ended, and why | The loop ends, or rejects with `SurrealLiveClosedError` | removed |
| `LiveSubscription#isManaged`, `#resource`, and the same of `Managed…` and `Unmanaged…` | Removed: the caller chose `live` or `liveOf`, and what it watches | Removed | removed |
| `ManagedLiveSubscription#ready` | Removed: `live` succeeds once the query is registered | `live` resolves once the query is registered | removed |

## Errors

```ts
// Effect
db.select(new RecordId("person", "nobody")).pipe(
    Effect.catchTag("SurrealNotFoundError", () => Effect.succeed(undefined)),
    Effect.retry({ while: isTransactionConflict, times: 3 }),
);

// Promise
try {
    return await db.select(new RecordId("person", "nobody"));
} catch (thrown) {
    if (thrown instanceof SurrealNotFoundError) return undefined;
    if (isSurrealError(thrown)) console.error(thrown._tag);
    throw thrown;
}
```

Each error says whether the request reached the server: `deliveryOf(error)` is `never-sent`, `outcome-unknown` or `answered`.

| 2.x | 3.0, in both APIs | Status |
| --- | --- | --- |
| `SurrealError` | `SurrealError`, the union of every tag | done |
| `ServerError`, `ErrorKind` | `ServerFailure`, the server's ten tags | done |
| `ValidationError` | `SurrealValidationError` | done |
| `ConfigurationError` | `SurrealConfigurationError` | done |
| `ThrownError` | `SurrealThrownError` | done |
| `QueryError` | `SurrealQueryError` | done |
| `SerializationError` | `SurrealSerializationError` | done |
| `NotAllowedError` | `SurrealNotAllowedError` | done |
| `NotFoundError` | `SurrealNotFoundError` | done |
| `AlreadyExistsError` | `SurrealAlreadyExistsError` | done |
| `InternalError` | `SurrealServerInternalError` | done |
| `AuthenticationError` | `SurrealAuthenticationError` | done |
| `AuthResolverError` | `SurrealAuthResolverError` | done |
| `CallTerminatedError` | `SurrealCallTerminatedError` | done |
| `ConnectionUnavailableError` | `SurrealConnectionUnavailableError` | done |
| `ReconnectExhaustionError` | `SurrealConnectionUnavailableError`, reason `reconnect-exhausted` | done |
| `UnexpectedServerResponseError` | `SurrealProtocolError`, reason `unexpected-answer` | done |
| `StreamProtocolError` | `SurrealProtocolError`, reason `broken-stream` | done |
| `HttpConnectionError` | `SurrealHttpError` | done |
| `LiveSubscriptionError` | `SurrealLiveClosedError`, with its `reason` | done |
| `UnsupportedVersionError` | `SurrealUnsupportedVersionError` | done |
| `UnavailableFeatureError` | `SurrealUnsupportedFeatureError` | done |
| `ExpressionError` | `SurrealExpressionError`; `expr` fails with it, and nothing throws | done |
| `SchemaValidationError` | `SurrealDecodeError` | done |
| `UnsupportedFeatureError` | Removed: a missing capability does not compile | removed |
| `UnsupportedEngineError` | Removed: a transport is chosen in code | removed |
| `ReconnectIterationError` | Removed: reconnecting is a `Schedule` | removed |
| `ResponseError` | Removed: a deprecated alias of `ServerError` | removed |
| `PublishError` | Removed: there is no event publisher | removed |
| `parseRpcError`, `RpcErrorObject`, `RpcErrorCause` | Not yet in 3.0. The client reads the server's errors into their tags itself | todo |
| `UnexpectedConnectionError`, `MissingNamespaceDatabaseError`, `InvalidSessionError`, `UnsuccessfulApiError`, `ImportError`, `SurrealSqonError` | Not yet in 3.0 | todo |

## Functions and values

The value classes and the codecs come from `@surrealdb/sqon`, and the core re-exports them. `DateTime`, `Decimal`, `Duration`, `FileRef`, the geometries, `Range`, `RecordId`, `RecordIdRange`, `StringRecordId`, `Table`, `Uuid` and the sized numbers are re-exported now. `surrealdb/schema` has a schema for each. The rest of sqon's exports are `todo` for the values lane.

| 2.x | Effect API | Promise facade | Status |
| --- | --- | --- | --- |
| `surql` | `surql`: each value is a binding, and a `BoundQuery` inside it is spliced in | The same | done |
| `BoundQuery` | `BoundQuery`, an immutable value | The same | done |
| `mergeBindings` | Removed: `BoundQuery#append`, and `surql` | The same | removed |
| `expr` | `expr(expression)`, an `Effect` of a `BoundQuery` that fails with `SurrealExpressionError` | `await db.runEffect(expr(expression))` | done |
| `raw` | `raw(text)` | The same | done |
| `eq`, `eeq`, `ne`, `gt`, `gte`, `lt`, `lte`, `contains`, `containsAny`, `containsAll`, `containsNone`, `inside`, `outside`, `intersects`, `matches`, `knn`, `between`, `and`, `or`, `not` | The same names | The same | done |
| `escapeIdent`, `escapeNumber`, `escapeIdPart`, `escapeRangeBound` | Re-exported from `@surrealdb/sqon`. `escapeNumber`, `escapeIdPart` and `escapeRangeBound` follow the server's key rules | The same | done |
| `equals`, `jsonify`, `toSurqlString`, `toSurrealqlString` | Re-exported from `@surrealdb/sqon` once the values lane lands them | The same | todo |
| `s`, `d`, `r`, `u` | Not yet in 3.0; the constructors of `StringRecordId`, `DateTime`, `RecordId` and `Uuid` | The same | todo |
| `isVersionSupported` | Kept as 2.2.2 has it (decision 8) | The same | todo |
| `queryParams`, `applyDiagnostics`, `dedupeTrace` | Not yet in 3.0 | Not yet in 3.0 | todo |
| `framesToChunks` | Removed: frames are read into chunks inside the WebSocket transport | Removed | removed |

## Settings with no 2.x call

These 2.x option groups have no call of their own. Each is `todo` in `v3/PARITY.md` and is not yet in 3.0: `CodecOptions`, `CborCodecOptions`, `ShapedCodecOptions` and `TextCodecOptions` (for the values lane); `ServerErrorOptions` (the fields of each error class, `ServerFields`); `SqlOptions`, `RequestOptions` and `CredentialedRequestOptions` (with `pgsql`, `mysql` and `api`); `SqlExportOptions` and `MlExportOptions` (with `export` and `exportModel`).

## Every other export

The exports of 2.x that are not called: classes, types and constants. Each has the same form in both APIs; the facade's entry re-exports the errors, and everything else is imported from the core entry. The form is the one `v3/PARITY.md` gives.

| 2.x | 3.0 | Status |
| --- | --- | --- |
| `InvalidDateError` | Re-exported from `@surrealdb/sqon` | todo |
| `InvalidRecordIdError` | Re-exported from `@surrealdb/sqon` | todo |
| `InvalidDurationError` | Re-exported from `@surrealdb/sqon` | todo |
| `InvalidDecimalError` | Re-exported from `@surrealdb/sqon` | todo |
| `InvalidNumberError` | Re-exported from `@surrealdb/sqon` | todo |
| `InvalidTableError` | Re-exported from `@surrealdb/sqon` | todo |
| `TextParseError` | Re-exported from `@surrealdb/sqon` | todo |
| `ShapedFrameError` | Re-exported from `@surrealdb/sqon` | todo |
| `InvalidRegexError` | Re-exported from `@surrealdb/sqon` | todo |
| `UnsupportedValueError` | Re-exported from `@surrealdb/sqon` | todo |
| `WireValueError` | Added: re-exported from `@surrealdb/sqon`. A subclass of `UnsupportedValueError`, thrown by `CborCodec#encode` and `ShapedCodec#encode` before anything is written, with `reason`, `path`, `detail` and `at` | done |
| `wireRejections` | Added: re-exported from `@surrealdb/sqon`. The rules of the strict wire check, the one list `WireRejection` is read from | done |
| `WireRejection` | Added: re-exported from `@surrealdb/sqon` | done |
| `WirePath` | Added: re-exported from `@surrealdb/sqon` | done |
| `jsonOnlyWireRejections` | Added: re-exported from `@surrealdb/sqon`. The rules only the JSON codec has, which CBOR carries | done |
| `JsonOnlyWireRejection` | Added: re-exported from `@surrealdb/sqon` | done |
| `ValueCodec` | Re-exported from `@surrealdb/sqon` | todo |
| `Jsonify` | Re-exported from `@surrealdb/sqon` | todo |
| `BoundIncluded` | Re-exported from `@surrealdb/sqon` | todo |
| `BoundExcluded` | Re-exported from `@surrealdb/sqon` | todo |
| `BigDecimal` | Re-exported from `@surrealdb/sqon` | todo |
| `Future` | Re-exported from `@surrealdb/sqon` | todo |
| `Geometry` | Re-exported from `@surrealdb/sqon` by `surrealdb`; `surrealdb/schema` has `GeometrySchema`, round-tripped over the protocol's vectors in `unit/client/schema-values.test.ts` | done |
| `GeometryCollection` | Re-exported from `@surrealdb/sqon` by `surrealdb`; `surrealdb/schema` has `GeometryCollectionSchema`, round-tripped over the protocol's vectors in `unit/client/schema-values.test.ts` | done |
| `GeometryLine` | Re-exported from `@surrealdb/sqon` by `surrealdb`; `surrealdb/schema` has `GeometryLineSchema`, round-tripped over the protocol's vectors in `unit/client/schema-values.test.ts` | done |
| `GeometryMultiLine` | Re-exported from `@surrealdb/sqon` by `surrealdb`; `surrealdb/schema` has `GeometryMultiLineSchema`, round-tripped over the protocol's vectors in `unit/client/schema-values.test.ts` | done |
| `GeometryMultiPoint` | Re-exported from `@surrealdb/sqon` by `surrealdb`; `surrealdb/schema` has `GeometryMultiPointSchema`, round-tripped over the protocol's vectors in `unit/client/schema-values.test.ts` | done |
| `GeometryMultiPolygon` | Re-exported from `@surrealdb/sqon` by `surrealdb`; `surrealdb/schema` has `GeometryMultiPolygonSchema`, round-tripped over the protocol's vectors in `unit/client/schema-values.test.ts` | done |
| `GeometryPoint` | Re-exported from `@surrealdb/sqon` by `surrealdb`; `surrealdb/schema` has `GeometryPointSchema`, round-tripped over the protocol's vectors in `unit/client/schema-values.test.ts` | done |
| `GeometryPolygon` | Re-exported from `@surrealdb/sqon` by `surrealdb`; `surrealdb/schema` has `GeometryPolygonSchema`, round-tripped over the protocol's vectors in `unit/client/schema-values.test.ts` | done |
| `IntervalParts` | Re-exported from `@surrealdb/sqon` | todo |
| `PlainDate` | Re-exported from `@surrealdb/sqon` | todo |
| `PlainTime` | Re-exported from `@surrealdb/sqon` | todo |
| `RecordIdValue` | Re-exported from `@surrealdb/sqon` by `surrealdb`, as a type | done |
| `Regex` | Re-exported from `@surrealdb/sqon` | todo |
| `F16` | Re-exported from `@surrealdb/sqon` by `surrealdb`; its value round-trips over the protocol's vectors in `unit/values/vectors.test.ts` | done |
| `F32` | Re-exported from `@surrealdb/sqon` by `surrealdb`; its value round-trips over the protocol's vectors in `unit/values/vectors.test.ts` | done |
| `I8` | Re-exported from `@surrealdb/sqon` by `surrealdb`; its value round-trips over the protocol's vectors in `unit/values/vectors.test.ts` | done |
| `I16` | Re-exported from `@surrealdb/sqon` by `surrealdb`; its value round-trips over the protocol's vectors in `unit/values/vectors.test.ts` | done |
| `I32` | Re-exported from `@surrealdb/sqon` by `surrealdb`; its value round-trips over the protocol's vectors in `unit/values/vectors.test.ts` | done |
| `SizedNumber` | Re-exported from `@surrealdb/sqon` | todo |
| `SizedNumberKind` | Re-exported from `@surrealdb/sqon` | todo |
| `U8` | Re-exported from `@surrealdb/sqon` by `surrealdb`; its value round-trips over the protocol's vectors in `unit/values/vectors.test.ts` | done |
| `U16` | Re-exported from `@surrealdb/sqon` by `surrealdb`; its value round-trips over the protocol's vectors in `unit/values/vectors.test.ts` | done |
| `U32` | Re-exported from `@surrealdb/sqon` by `surrealdb`; its value round-trips over the protocol's vectors in `unit/values/vectors.test.ts` | done |
| `U64` | Re-exported from `@surrealdb/sqon` by `surrealdb`; its value round-trips over the protocol's vectors in `unit/values/vectors.test.ts` | done |
| `Timestamp` | Re-exported from `@surrealdb/sqon` | todo |
| `TimestampTuple` | Re-exported from `@surrealdb/sqon` | todo |
| `Value` | Re-exported from `@surrealdb/sqon` | todo |
| `FlatBufferCodec` | Re-exported from `@surrealdb/sqon` | todo |
| `JsonCodec` | Re-exported from `@surrealdb/sqon`. Changed: `encode` makes the strict wire check of `CborCodec`, with the path to what fails it, and refuses `NaN` and the infinities too, which JSON has no form for: 2.x wrote a `Map` as an object, an `ArrayBuffer` as `{}`, an instance of another class, a function or a symbol as itself, and dropped a symbol key and a key named `__proto__`. A bigint is still written as itself, for a writer that puts it in the text as an integer. `decode` keeps a field that is NONE, as `undefined`, where 2.x dropped it. A datetime's text is read by the server's rule, with `useNativeDates` too | done |
| `BlockReader` | Re-exported from `@surrealdb/sqon` | todo |
| `decodeRow` | Re-exported from `@surrealdb/sqon` | todo |
| `ShapedBlock` | Re-exported from `@surrealdb/sqon` | todo |
| `BLOCK_THRESHOLD` | Re-exported from `@surrealdb/sqon` | todo |
| `Columns` | Re-exported from `@surrealdb/sqon` | todo |
| `MAX_COLUMNS` | Re-exported from `@surrealdb/sqon` | todo |
| `MAX_DEPTH` | Re-exported from `@surrealdb/sqon` | todo |
| `MAX_FIXED` | Re-exported from `@surrealdb/sqon` | todo |
| `MAX_SHAPES` | Re-exported from `@surrealdb/sqon` | todo |
| `MAY_BE_ABSENT` | Re-exported from `@surrealdb/sqon` | todo |
| `MAY_BE_NULL` | Re-exported from `@surrealdb/sqon` | todo |
| `NO_SLOT` | Re-exported from `@surrealdb/sqon` | todo |
| `SHAPED_TAG` | Re-exported from `@surrealdb/sqon` | todo |
| `SHAPED_VERSION` | Re-exported from `@surrealdb/sqon` | todo |
| `deriveShape` | Re-exported from `@surrealdb/sqon` | todo |
| `kindOf` | Re-exported from `@surrealdb/sqon` | todo |
| `ByteReader` | Re-exported from `@surrealdb/sqon` | todo |
| `Slices` | Re-exported from `@surrealdb/sqon` | todo |
| `Column` | Re-exported from `@surrealdb/sqon` | todo |
| `DynamicDecoder` | Re-exported from `@surrealdb/sqon` | todo |
| `DynamicEncoder` | Re-exported from `@surrealdb/sqon` | todo |
| `writeBlock` | Re-exported from `@surrealdb/sqon` | todo |
| `writeRow` | Re-exported from `@surrealdb/sqon` | todo |
| `ApiRequest` | Not yet in 3.0 | todo |
| `PathDef` | Not yet in 3.0 | todo |
| `DefaultPaths` | Not yet in 3.0 | todo |
| `SessionEvents` | Not yet in 3.0 | todo |
| `SurrealEvents` | Not yet in 3.0 | todo |
| `HttpEngine` | `HttpTransport.layer(url, options)`: the transport alone, with the session carried on each call (`transport/Http.ts`; `typecheck/transport/layers.ts`, `unit/transport/layers.test.ts`, `unit/transport/http.test.ts`) | done |
| `RpcEngine` | Removed: the base both engines shared. Each transport implements `Transport.ts` on its own (decision 15): WebSocket on the machine, HTTP one `fetch` per call | removed |
| `QueryStreamFrame` | Removed: a frame is not shown to the caller; `StreamChunk` in `transport/WebSocket.ts` is what a reader of a streamed query sees | removed |
| `WebSocketEngine` | `WebSocketTransport.layer(url, options)`: the transport and the four capabilities (`transport/WebSocket.ts`; `typecheck/transport/layers.ts`, `unit/transport/layers.test.ts`, `routing.test.ts`, `restore.test.ts`, `fault.test.ts`, `server.integration.ts`) | done |
| `ErrorDetail` | `OpenDetail` | done |
| `AuthErrorDetail` | `AuthDetail` | done |
| `ValidationErrorDetail` | `ValidationDetail` | done |
| `ConfigurationErrorDetail` | `ConfigurationDetail` | done |
| `QueryErrorDetail` | `QueryDetail` | done |
| `SerializationErrorDetail` | `SerializationDetail` | done |
| `NotAllowedErrorDetail` | `NotAllowedDetail` | done |
| `NotFoundErrorDetail` | `NotFoundDetail` | done |
| `AlreadyExistsErrorDetail` | `AlreadyExistsDetail` | done |
| `ConnectionErrorDetail` | `ServerConnectionDetail` | done |
| `RootAuth` | Not yet in 3.0 | todo |
| `NamespaceAuth` | Not yet in 3.0 | todo |
| `DatabaseAuth` | Not yet in 3.0 | todo |
| `AccessSystemAuth` | Not yet in 3.0 | todo |
| `AccessBearerAuth` | Not yet in 3.0 | todo |
| `AccessRecordAuth` | Not yet in 3.0 | todo |
| `SystemAuth` | Not yet in 3.0 | todo |
| `AccessAuth` | Not yet in 3.0 | todo |
| `AnyAuth` | Not yet in 3.0 | todo |
| `AuthOrToken` | Not yet in 3.0 | todo |
| `ProvidedAuth` | Not yet in 3.0 | todo |
| `AuthCallable` | Not yet in 3.0 | todo |
| `AuthCache` | Not yet in 3.0 | todo |
| `AuthResolverOnConnect` | Not yet in 3.0 | todo |
| `AuthResolverOnRequest` | Not yet in 3.0 | todo |
| `AuthProvider` | Not yet in 3.0 | todo |
| `DiagnosticKey` | Not yet in 3.0 | todo |
| `DiagnosticResult` | Not yet in 3.0 | todo |
| `DiagnosticEvent` | Not yet in 3.0 | todo |
| `ExprCtx` | `ExprCtx`, with `def` and an optional `fail` | done |
| `ExprLike` | `ExprLike` | done |
| `Values` | Not yet in 3.0 | todo |
| `Output` | Not yet in 3.0 | todo |
| `Mutation` | Not yet in 3.0 | todo |
| `Nullable` | Not yet in 3.0 | todo |
| `AnyRecordId` | Not yet in 3.0 | todo |
| `LIVE_ACTIONS` | Not yet in 3.0 | todo |
| `LiveResource` | Not yet in 3.0 | todo |
| `LiveAction` | Not yet in 3.0 | todo |
| `LiveMessage` | `LiveEvent<A>`, with `GAP` for a restart | done |
| `AddPatch` | Not yet in 3.0 | todo |
| `RemovePatch` | Not yet in 3.0 | todo |
| `ReplacePatch` | Not yet in 3.0 | todo |
| `ChangePatch` | Not yet in 3.0 | todo |
| `CopyPatch` | Not yet in 3.0 | todo |
| `MovePatch` | Not yet in 3.0 | todo |
| `TestPatch` | Not yet in 3.0 | todo |
| `Patch` | Not yet in 3.0 | todo |
| `EventPayload` | Removed: replaced by Effect's `Stream` and `PubSub` (`v3/SHAPE.md`, what 2.x code goes away) | removed |
| `EventPublisher` | Removed: replaced by Effect's `Stream` and `PubSub` (`v3/SHAPE.md`, what 2.x code goes away) | removed |
| `RpcQueryResult` | Not yet in 3.0 | todo |
| `RpcQueryResultOk` | Not yet in 3.0 | todo |
| `RpcQueryResultErr` | Not yet in 3.0 | todo |
| `RpcRequest` | Not yet in 3.0 | todo |
| `RpcResponse` | Not yet in 3.0 | todo |
| `RpcSuccessResponse` | Not yet in 3.0 | todo |
| `RpcErrorResponse` | Not yet in 3.0 | todo |
| `SqlDialect` | Not yet in 3.0 | todo |
| `SqlBatchEntry` | Not yet in 3.0 | todo |
| `SqlStatements` | Not yet in 3.0 | todo |
| `SqlType` | Not yet in 3.0 | todo |
| `SqlColumn` | Not yet in 3.0 | todo |
| `SqlCommand` | Not yet in 3.0 | todo |
| `SqlError` | Not yet in 3.0 | todo |
| `SqlStatementOk` | Not yet in 3.0 | todo |
| `SqlStatementErr` | Not yet in 3.0 | todo |
| `SqlStatementResult` | Not yet in 3.0 | todo |
| `SqlResult` | Not yet in 3.0 | todo |
| `StandardSchemaV1` | `StandardSchema.StandardSchemaV1` from `effect`, taken by every `decoder` | todo |
| `QueryResponseKind` | Not yet in 3.0 | todo |
| `ConnectionStatus` | Not yet in 3.0 | todo |
| `EngineFactory` | Not yet in 3.0 | todo |
| `Codecs` | Not yet in 3.0 | todo |
| `DataStream` | Not yet in 3.0 | todo |
| `QueryType` | Not yet in 3.0 | todo |
| `RetryValue` | Not yet in 3.0 | todo |
| `CodecRegistry` | Not yet in 3.0 | todo |
| `TransferProgress` | Not yet in 3.0 | todo |
| `ProgressCallback` | Not yet in 3.0 | todo |
| `SurrealEngine` | Not yet in 3.0 | todo |
| `EngineEvents` | Not yet in 3.0 | todo |
| `CompilableQuery` | Not yet in 3.0 | todo |
| `InnerQuery` | Not yet in 3.0 | todo |
| `QueryLike` | Not yet in 3.0 | todo |
| `ConnectionSession` | Not yet in 3.0 | todo |
| `ConnectionState` | Not yet in 3.0 | todo |
| `CredentialSource` | Not yet in 3.0 | todo |
| `DriverContext` | Not yet in 3.0 | todo |
| `RecordResult` | Not yet in 3.0 | todo |
| `VersionInfo` | Not yet in 3.0 | todo |
| `QueryStats` | Not yet in 3.0 | todo |
| `QueryChunk` | Not yet in 3.0 | todo |
| `QueryResponseSuccess` | Not yet in 3.0 | todo |
| `QueryResponseFailure` | Not yet in 3.0 | todo |
| `QueryResponse` | Not yet in 3.0 | todo |
| `TRACE_KINDS` | Not yet in 3.0 | todo |
| `TraceKind` | Not yet in 3.0 | todo |
| `TraceRelation` | Not yet in 3.0 | todo |
| `TraceReference` | Not yet in 3.0 | todo |
| `TraceLink` | Not yet in 3.0 | todo |
| `QueryTrace` | Not yet in 3.0 | todo |
| `ChannelIterator` | Removed: replaced by Effect's `Stream` and `PubSub` (`v3/SHAPE.md`, what 2.x code goes away) | removed |
| `Features` | `ServerFeature` and `serverFeatures` | todo |
| `StreamedRow` | Not yet in 3.0 | todo |
| `Frame` | Not yet in 3.0 | todo |
| `ValueFrame` | Not yet in 3.0 | todo |
| `ErrorFrame` | Not yet in 3.0 | todo |
| `DoneFrame` | Not yet in 3.0 | todo |
| `MINIMUM_VERSION` | Kept as 2.2.2 has it (decision 8) | todo |
| `MAXIMUM_VERSION` | Kept as 2.2.2 has it (decision 8) | todo |
| `UnmanagedLiveSubscription` | `LiveHandle`, from `liveOf`, never restarted | done |
| `LiveDispatcher` | Removed: replaced by Effect's `Stream` and `PubSub` (`v3/SHAPE.md`, what 2.x code goes away) | removed |
| `Publisher` | Removed: replaced by Effect's `Stream` and `PubSub` (`v3/SHAPE.md`, what 2.x code goes away) | removed |
| `StatementResult` | Not yet in 3.0 | todo |
| `StatementOf` | Not yet in 3.0 | todo |
| `ChunkSource` | Not yet in 3.0 | todo |
| `RowStream` | Not yet in 3.0 | todo |
| `StatementStream` | Not yet in 3.0 | todo |

## Members of errors, frames and events

A 2.x getter of a server error is a case of the 3.0 error's `details`, a union tagged by `kind`.

| 2.x | 3.0 | Status |
| --- | --- | --- |
| `ValidationError#isParseError`, `#parameterName` | `SurrealValidationError`: `details?.kind === "Parse"`; `details.details.name` of `kind === "InvalidParameter"` | done |
| `ConfigurationError#isLiveQueryNotSupported` | `SurrealConfigurationError`: `details?.kind === "LiveQueryNotSupported"` | done |
| `QueryError#isNotExecuted`, `#isTimedOut`, `#isCancelled`, `#timeout` | `SurrealQueryError`: `details?.kind` is `"NotExecuted"`, `"TimedOut"` (with `details.duration`) or `"Cancelled"` | done |
| `SerializationError#isDeserialization` | `SurrealSerializationError`: `details?.kind === "Deserialization"` | done |
| `NotAllowedError#isTokenExpired`, `#isInvalidAuth` | `SurrealNotAllowedError`: `details?.kind === "Auth"` with `details.details.kind` `"TokenExpired"` or `"InvalidAuth"` | done |
| `NotAllowedError#isScriptingBlocked`, `#methodName`, `#functionName` | `details?.kind` `"Scripting"`; `details.details.name` of `"Method"` or `"Function"` | done |
| `NotFoundError#tableName`, `#recordId`, `#methodName`, `#namespaceName`, `#databaseName` | `SurrealNotFoundError`: `details.details.name` of `kind` `"Table"`, `"Method"`, `"Namespace"` or `"Database"`; `details.details.id` of `"Record"` | done |
| `HttpConnectionError#status`, `#buffer`, `#statusText` | `SurrealHttpError`: `status`, and `body`, the answer as text. `statusText`: not yet in 3.0 | todo |
| `UnsupportedVersionError#minimum`, `#maximum` | `SurrealUnsupportedVersionError`: the same fields | done |
| `SchemaValidationError#issues`, `#subject` | `SurrealDecodeError`: `cause` holds the issues; `statement` says which answer failed. `subject`: not yet in 3.0 | todo |
| `Frame#isValue`, `#isError`, `#isDone` | `QueryChunk`'s `kind`: `"rows"` or `"single"`, `"failed"`, `"finished"` | done |
| `Publisher#subscribe`, `#subscribeFirst`, `#publish` | Removed: watch a `Subscribable`'s `changes`, a `Stream`; take its first element with `Stream.take(1)` | removed |
| `QueryStats` fields | Not yet in 3.0 | todo |
| `QueryTrace#relations`, `#references`, `#links`, `#subscriptions`, `#partial` | `QueryTrace`, the same fields, read-only | done |
| `SurrealEvents.disconnected` | `db.status` becomes `"closed"` | done |
| The `require` condition | Removed: ESM only (decision 7). A CommonJS program loads the package with `require` of an ES module | removed |
| The `node` condition | Not yet in 3.0: there is one build, with no rendering for `util.inspect` | todo |

## Writing a transport of your own

2.x had no transport contract to implement. A transport written for 3.0 before this change must now:

- implement `copy(value)` on its `TransportShape`: the value as the server would receive it, a round trip through the codec the connection writes with. The client keeps a session's variables as `copy` gives them, so it is required, and a shape without it does not compile;
- run the check a `CheckedCall`, a `begin` given `CheckedBeginOptions` and a stream given a `CheckedCall` carry, in the turn it is about to write the call, and fail with the check's `SurrealUsageError`, unsent, when it gives one. `TransportRequest`, `TransactionBegin` and `StreamRequest` are the overloads to implement; only a checked form can fail with `SurrealUsageError`;
- when it can, send the call a `Call`'s `compensate` gives for an answer that comes after the call's deadline, once. A transport that cannot leaves the late answer's work in place.

## Writing a helper over the facade

A client's type holds what its layer provided: `SurrealClient<Capability.All>` over WebSocket and `SurrealClient<never>` over HTTP. Neither is a subtype of the other, because a call whose capability is missing is not callable. So a helper that takes any client is generic in what it was given:

```ts
const tenant = <S>(db: PromiseSession<S>) => db.query("RETURN $tenant");
```

A program in the Effect API runs with the client's services through `db.runEffect(program)`. It may need `Surreal` and what the layer provided, and nothing else.

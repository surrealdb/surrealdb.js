# Migrating from 2.x to 3.0

3.0 has two ways in. Both run the same client:

- **The Effect API** (`@surrealdb/effect`). Every operation returns an `Effect` or a `Stream`, the client is a service, and you connect by building a layer.
- **The Promise facade** (`surrealdb`, which re-exports `@surrealdb/effect/promise`). The same operations return native Promises and async iterables. Each Promise's type names the errors it can reject with. A rejection is the same error instance the core fails with, so `instanceof` and `_tag` both work.

The packages are `@surrealdb/effect`, with the entries `@surrealdb/effect`, `@surrealdb/effect/promise`, `@surrealdb/effect/schema` and `@surrealdb/effect/testing`, and `surrealdb`, which holds only the Promise entry. Install `surrealdb` for the Promise API, or `@surrealdb/effect` for the Effect API. The 2.x API is gone. The examples are fragments for the matching API. See `packages/tests/surrealdb/typecheck/promise/migrating.ts` for imports, schema definitions and the surrounding functions. Run each Effect with a matching layer and close each Promise client after awaiting its last operation.

This guide maps every 2.x call in [`v3/PARITY.md`](v3/PARITY.md): each function, method and option, and each type. The test files have their rows there. `bun run v3:migrating` fails when a row of `v3/PARITY.md` has no line here.

The **Status** column is the row's status in [`v3/PARITY.md`](v3/PARITY.md):

- `done`: the 3.0 form exists and is proved.
- `todo`: the form shown is the one 3.0 means to have, or the work is not built yet ("not yet in 3.0").
- `removed`: the 2.x call has no 3.0 counterpart, and the reason is given.

## Code written against a 3.0 alpha

The 3.0 alphas were installed from git and never published to npm. 3.0 keeps no compatibility layer for their shapes (decision 1 of [`v3/DECISIONS.md`](v3/DECISIONS.md)), so code written against one needs these edits:

- **The Effect API is `@surrealdb/effect`.** Import from `@surrealdb/effect` where the code imported from `surrealdb`, and from `@surrealdb/effect/schema` and `@surrealdb/effect/testing` where it imported `surrealdb/schema` and `surrealdb/testing`. The package split needs no other edit in an Effect program.
- **The Promise API is `surrealdb`.** Import `SurrealClient` from `surrealdb` where the code imported `surrealdb/promise`; `RecordId`, `Table`, `surql` and the other values come from the same import. A Promise program that builds its own layer with `Surreal.layer` or `Surreal.layerHttp`, runs Effect code through `runEffect` with `Surreal.withSession` or `Surreal.withRequestTimeout`, or calls `versionSupports`, imports those from `@surrealdb/effect`. `SurrealClient.connect` takes that layer as before.
- **The data comes before the options.** `query`, `gql`, `insert` and `relate` take the data as its own argument: see [Data before options in the Promise API](#data-before-options-in-the-promise-api). `create`, `update` and `upsert` have no data argument, so their `content`, `merge`, `replace` and `patch` options need no edit.
- **A token is a `Secret`.** A token the Promise API gives back is an `AccessToken` or a `RefreshToken`, each a `Secret`, not the core's `Redacted`. Call `reveal(token)` where the code called `Redacted.value(token)`.
- **A builder is sent when it is awaited.** In the alphas each Promise call was sent when it was made. Now `select`, `create`, `update`, `upsert`, `insert`, `delete`, `relate`, a session's `run` and `query` return a builder, which is sent when it is first awaited or its `then`, `catch` or `finally` is called, as in 2.x. A builder that is never awaited sends nothing: `void db.delete(id)` deletes nothing, while `db.delete(id).catch(report)` sends. Each builder extends `Promise`, so a lint rule for floating promises, such as typescript-eslint's `no-floating-promises`, finds the calls that need an `await`.
- **Two fixes change what earlier alphas did:** [Session cleanup from alpha.15](#session-cleanup-from-alpha15) and [Early exits in a batch from alpha.14](#early-exits-in-a-batch-from-alpha14).

## What changes everywhere

| 2.x | 3.0 |
| --- | --- |
| A builder you `await`, such as `db.select(t).where(...).limit(5)` | Effect: no builders and no thenables (decision 9); options go in an object. Facade: the same chains, sent when awaited, each method an option of the call, or the options object. A clause neither has is written in SurrealQL with `surql`, and run with `query` or `execute` |
| `select<T>()`, `.as(schema)` | Effect: `decoder` in the options, an Effect Schema or any Standard Schema; with no decoder the answer is `unknown` (decision 10). Facade: `select<T>()` and each call's type parameter as in 2.x, which nothing checks, or a `decoder`, which checks the answer; `.as(schema)` is a `decoder` |
| A thrown `ServerError` subclass | A tagged error with a `Surreal` prefix. In the Effect API it is in the error channel, so `Effect.catchTag` handles it. In the facade the Promise rejects with it, and `Failures<typeof p>` names every tag |
| Plain strings for namespace, database, access, tokens and live ids | Effect: brands, `Namespace("app")`, `Database("main")`, `AccessName(...)`, `AccessToken(Redacted.make(...))`, `LiveQueryId(...)` (decision 29). Facade: plain strings, as in 2.x, or the brands |
| A password as a string | Effect: `Redacted.make("...")`, so that it never prints. Facade: a string, as in 2.x, a `Secret`, which never prints, or a `Redacted`; the facade makes each `Redacted` before the core sees it |
| Tokens a sign-in answers, as strings | Effect: `Redacted`, so that they never print. Facade: its own `AccessToken` and `RefreshToken`, each a `Secret` that prints as `<redacted>`, and `Tokens` of the two; `authenticate` and `refresh` take them back, and `reveal(token)` gives the text where it must leave the program |
| An operation the engine cannot do throws `UnsupportedFeatureError` | A capability. Over HTTP, `live`, `queryRows`, `withTransaction` and `newSession` do not compile (decision 30) |
| `package.json#exports`: `import`, `require` and `node` conditions | One `types` and one `default` condition for each entry. ESM only (decision 7): a CommonJS program loads the package with `require` of an ES module, from Node 22.19. No `node` export condition is needed: each value class renders itself for `util.inspect`, as the `node` build of 2.2.2 rendered it |
| `.signal(abort)` | Effect: interruption. Facade: `{ signal }` in any call's options |
| `.requestTimeout(ms)` | `Surreal.withRequestTimeout(limit)` piped to the call: a duration, or `"none"` for 2.2.2's `0`, in place of the layer's `requestTimeout`; it fails with `SurrealTimeoutError` and says whether the call was sent. `Effect.timeout` around a call only shortens. Facade: `{ requestTimeout }` in the call's options; `{ timeout }` abandons the call |
| A call written to a socket that dropped is sent again | It fails with `SurrealCallTerminatedError` and is never repeated (decision 17). Repeat a read with `Effect.retry`, or make the connection with `resendPending: true` to write such calls again after the reconnect: `WebSocketTransport.layer(url, { resendPending: true })`, or `reconnect: { resendPending: true }` in the Promise API |
| An HTTP call answered 503 is sent once more | It is never sent again: it may have run. It fails with `SurrealHttpError`, whose `retryAfter` is the wait the server's `Retry-After` header named, when it named one. Wait that long in your own `Effect.retry` if the call is safe to repeat |
| A streamed query over WebSocket has no deadline | It is under the request timeout, as every other call is |
| A call made before the connection is ready waits for it | With `startup: "background"`, a start that fails because the connection never became ready fails `startup`, and every later call fails with `SurrealConnectionUnavailableError` of reason `startup-failed`; nothing more is sent |
| Authenticating as another identity keeps the earlier refresh token | It lets go of it: a restore after a reconnect uses the new identity's token and spends nothing of the old one |

## Runtimes

3.0 is ESM only and needs Node 22.19 or later, as Effect does; a CommonJS program loads it with `require` of an ES module. The same program, through both APIs and over WebSocket and HTTP, runs against a real server on Node 22.19, Bun, Deno, headless Chromium and, as a smoke test, Cloudflare's `workerd`: `bun run v3:runtime:<runtime>`, in CI on every push. The test suites themselves run under Bun. React Native is not tested. Node 22.19 does not parse `await using`: write `try` and `finally` there, or let TypeScript lower it.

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
    namespace: "app",
    database: "main",
    auth: { username: "root", password: "root" },
    reconnect: { retryDelay: 1000, retryDelayMultiplier: 1 },
});
```

A Promise program imports nothing from `effect`: each name is a string, each password, key and token a string or a `Secret`, `reconnect` takes 2.x's `ReconnectOptions`, and `expr` gives its query at once, as in 2.x. The calls take 2.x's type parameters and positional data: `select<Person>(table)`, `insert(table, data)`, `insert(data)`, `relate(from, edge, to, data)`, `query<[Person[]]>(text, bindings)` and `run(name, version, args)`. The data argument is always the data, whatever keys it has, and the options come after it: `query(text, bindings, { decoder })`, `insert(table, data, { ignore: true })`. Typed data is checked against the fields of its type, and may have others, as in 2.2.2. The `surrealdb` package exports every value of the data model (`RecordId`, `Table`, `DateTime` and the rest), `surql`, the expression helpers and the errors.

An address is typed by its scheme (decision 34). A `string` from configuration goes through `isWebSocketUrl` or `isHttpUrl` first, or the layer reads it itself: `Surreal.layerConfig` reads the address, the namespace, the database and a system user from Effect `Config`, the password with `Config.Redacted`, and builds `layerWebSocket` or `layerHttp` by the address's scheme. An address read as text gives the capabilities both transports have; one read as a WebSocket address, with `Config.schema` of a `wss://` template, gives the WebSocket's:

```ts
// Effect, from the environment or the context's ConfigProvider
const configured = Surreal.layerConfig({
    url: Config.String("SURREAL_URL"),
    namespace: Config.String("SURREAL_NAMESPACE").pipe(Config.map(Namespace)),
    database: Config.String("SURREAL_DATABASE").pipe(Config.map(Database)),
    user: Config.all({
        username: Config.String("SURREAL_USER"),
        password: Config.Redacted("SURREAL_PASS"),
    }),
});

// Promise: the layer form of connect takes it
await using db = await SurrealClient.connect(configured);
```

The URL form accepts transport settings in `transport`, including the WebSocket heartbeat. You can also pass the composed transport and client layers directly to the facade.

```ts
await using db = await SurrealClient.connect(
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
| `new Surreal()` then `connect(url, options)` | Build `Surreal.layerWebSocket(url, config)` or `Surreal.layerHttp(url, config)`, or `Surreal.layer(config)` over a transport's layer. An address whose path does not end `/rpc` gets it appended, as 2.2.2 does (ruling 10), and a mount path is kept | `SurrealClient.connect(url, options)`, or `SurrealClient.connect(layer)`, with the same address | done |
| `Surreal#close` | Close the scope the layer was built in, for example the end of `Effect.provide` | `db.close()`, or `await using db` | done |
| `Surreal#ready` | With the default `startup: "connected"`, the layer is built once the first connection is ready | `connect` resolves once the first connection is ready | done |
| `Surreal#status` | `db.status.current`; `db.status.changes` to watch. It cannot be set (decision 35) | `db.status()`; `db.statusChanges()` to watch | done |
| `Surreal#isConnected` | `db.status.current`, compared with `"connected"` | `(await db.status()) === "connected"` | done |
| `Surreal#subscribe` (`connecting`, `connected`, `reconnecting`, `disconnected`, `error`) | `Stream.runForEach(db.status.changes, ...)`; `error` is `db.status.failure.changes`, each failure to connect, and `db.status.renewal.changes`, each renewal before expiry that failed | `for await (const status of db.statusChanges())`; `db.failureChanges()`, `db.renewalChanges()` | done |
| `Surreal#health` | `db.health` | `db.health()` | done |
| `Surreal#version` | `db.version` | `db.version()` | done |
| `Surreal#isFeatureSupported` | `db.supports(feature)`, by 2.2.2's version gates. A call the server's version cannot make fails with `SurrealUnsupportedFeatureError`; what a transport cannot do is a capability (decision 30) | `db.supports(feature)` | done |
| `Surreal#import` | `db.import(text)`: text, bytes, a `Blob` or a `ReadableStream`, under `Capability.Transfer` (WebSocket, HTTP and the embedded engines). Statements that failed are `SurrealImportError` | `db.import(text)` | done |
| `Surreal#export` | `db.export({ tables: ["person"] })`, the text, under `Capability.Transfer` | `db.export({ tables: ["person"] })` | done |
| `Surreal#exportModel` | Deprecated. `db.exportModel({ name, version })` and `exportModelStream` require a compatible server with SurrealML and `Capability.Endpoints`. [SurrealDB 4.0 removed SurrealML](https://surrealdb.com/docs/operate/upgrading/3x-to-4x#surrealml-is-removed). | Both forms are deprecated here too. On 4.x the SDK refuses before sending. | done |
| `SurrealRequestScope#import`, `SurrealRequestScope#export`, `SurrealRequestScope#exportModel` | Interrupt the fiber running the operation on the client (decision 9). | Pass `signal` to the client operation. | removed |
| `createRemoteEngines` | Removed: a transport is a layer chosen in code (decision 15) | The URL form chooses it by the scheme | removed |
| `@surrealdb/node.createNodeEngines` | `Layer.provideMerge(Surreal.layer(config), NodeEngine.layer({ storage }))`, from `@surrealdb/node` | `SurrealClient.connect({ engine: NodeEngine.layer({ storage }), namespace, database })`, with nothing from `effect` | done |
| `@surrealdb/node.engineVersion` | `NodeEngine.version` | `engineVersion()`, as in 2.x: the version as a string | done |
| `@surrealdb/wasm.createWasmEngines` | `WasmEngine.layerLocal({ storage })`, under `Surreal.layer(config)` | `SurrealClient.connect({ engine: WasmEngine.layerLocal({ storage }) })` | done |
| `@surrealdb/wasm.createWasmWorkerEngines` | `WasmEngine.layerWorker({ storage, createWorker })`, under `Surreal.layer(config)` | `SurrealClient.connect({ engine: WasmEngine.layerWorker({ storage }) })` | done |
| `@surrealdb/node.NodeEngine`, `@surrealdb/wasm.WebAssemblyEngine` | Removed: an engine is a transport layer | Removed | removed |

### Connection options

| 2.x | Effect API | Promise facade | Status |
| --- | --- | --- | --- |
| `ConnectOptions.namespace`, `ConnectOptions.database` | `namespace: Namespace(...)`, `database: Database(...)` in the layer's config | `namespace: "app"`, `database: "main"` in `connect`'s options | done |
| `ConnectOptions.authentication` | `auth: Auth.provider(effect)` or `auth: Auth.token(token)`. A provider is asked when the session is made, again after a reconnect when its token is no longer valid, and again `expiryMargin` before its access token expires, 60 seconds by default, which renews it; over HTTP also when the server refuses the token with 401. So it must be safe to repeat | `auth`, as 2.x takes it: credentials, which the session signs in with again whenever it must; a token as a string; or a function that returns either, or a Promise of one. The core's `Auth` also works | done |
| `ConnectOptions.reconnect`, `ReconnectOptions.enabled` | `reconnect`, a `Schedule`. `Schedule.recurs(0)` does not reconnect. HTTP has no reconnect, and the option does not compile there | `reconnect`, as 2.x takes it: `true`, `false`, or `ReconnectOptions`, each field with 2.x's default. A `Schedule` also works | done |
| `ConnectOptions.reconnect` under `Surreal.layer` | `Surreal.layer(config)` takes no `reconnect`: the transport's layer reconnects, so give the schedule to `WebSocketTransport.layer(url, { reconnect })`, or use `Surreal.layerWebSocket` | `connect` of a layer built so | done |
| `ReconnectOptions.attempts` | `Schedule.recurs(n)` | `reconnect: { attempts }`, as in 2.x: `n` attempts after the first, `-1` for no limit | done |
| `ReconnectOptions.retryDelay`, `retryDelayMultiplier` | `Schedule.exponential(base, factor)` | `reconnect: { retryDelay, retryDelayMultiplier }`, as in 2.x | done |
| `ReconnectOptions.retryDelayMax` | `Schedule.modifyDelay` | `reconnect: { retryDelayMax }`, as in 2.x | done |
| `ReconnectOptions.retryDelayJitter` | `Schedule.jittered` | `reconnect: { retryDelayJitter }`, as in 2.x | done |
| `ReconnectOptions.catch` | The schedule's input is the attempt's failure; `Schedule.while` decides | `reconnect: { catch }`, as in 2.x: told each failure, and `false` stops the attempts | done |
| `ReconnectOptions.resendPending` (2.x after 2.2.2, `true` by default) | `resendPending: true` in `WebSocketTransport.layer`'s options, or in `transport` of `Surreal.layerWebSocket`. `false` by default (decision 17) | `reconnect: { resendPending: true }`, or `transport: { resendPending: true }`. `false` by default, unlike 2.x. A call of a transaction, a live query's registration, a streamed query and a call that authenticates are never written again | done |
| `ConnectOptions.requestTimeout` | `requestTimeout` in the layer's config: `SurrealTimeoutError`, with `sent`. As in 2.2.2, it does not apply to `import`, `export` and `exportModel`, which only `Surreal.withRequestTimeout` bounds | The same; a call's own `timeout` abandons the call and rejects with a `DOMException` named `TimeoutError` | done |
| `ConnectOptions.pingInterval`, `pongTimeout`, `DriverOptions.pingInterval`, `pongTimeout` | `heartbeat: { interval, timeout }` in `WebSocketTransport.layer`'s options | The layer form of `connect` | done |
| `ConnectOptions.versionCheck` | `checkVersion` in the transport's options | The layer form of `connect` | done |
| `ConnectOptions.invalidateOnExpiry`, `ConnectOptions.expiryMargin` | `invalidateOnExpiry` and `expiryMargin`, a `Duration.Input`, in the layer's config: a session is renewed, or invalidated, that long before its access token expires, and a restore after a reconnect reads them as 2.2.2's did. Over `Surreal.layer` they are also the WebSocket transport's own options | The same, in the options of `connect` | done |
| `ConnectOptions.retry`, `RetryOptions.*` | `Effect.retry` around the call, with a `Schedule`. A conflict is repeated for an atomic unit only: `retryConflicts` (decision 37) | `retryConflicts` on `transaction` and `withTransaction`, which takes `true`, `false` or 2.x's `RetryOptions` (but `retryable`: only a conflict is repeated); a loop of the caller's own otherwise | removed |
| `DriverOptions.websocketImpl` | `dial` in `WebSocketTransport.layer`'s options | The layer form of `connect` | done |
| `DriverOptions.fetchImpl`, `FetchOptions.*` | `fetch` in `HttpTransport.layer`'s options. Your own `fetch` sets what it needs on each request | The layer form of `connect` | done |
| `DriverOptions.codecs`, `DriverOptions.shaped` | Supply codec instances in the transport's `codecs` option, including `codecs.shaped` when needed. | Use `transport.codecs` or pass a layer. | done |
| `DriverOptions.codecOptions` | Configure each codec when constructing it. | The same | removed |
| `DriverOptions.streaming` | `queryRows`, which needs `Capability.Streaming` | `queryRows` | removed |
| `DriverOptions.engines` | Choose an engine's transport layer in code (decisions 15 and 34). | Pass that layer to `connect`. | removed |
| `DriverOptions.fetchOptions` | Supply a `fetch` function to `HttpTransport.layer` that applies the options to each request. | Use `transport.fetch` or pass the layer. | done |

## Sessions and authentication

| 2.x | Effect API | Promise facade | Status |
| --- | --- | --- | --- |
| `SurrealSession` | `Session` | `PromiseSession<S>` for a helper, `PromiseSessionHandle<S>` for a session you can close | done |
| `Surreal#newSession` | `db.newSession(options)`, in a `Scope`; needs `Capability.Sessions` | `await db.newSession(options)`, closed with `close()` or `await using` | done |
| `Surreal#closeSession`, `SurrealSession#closeSession` | Leave the scope `newSession` ran in. A later call fails with `SurrealUsageError`, reason `session-closed` | `session.close()` | done |
| `SurrealSession#Symbol.asyncDispose` | Leaving the scope | `await using session = await db.newSession()` | removed |
| `Surreal#sessions` | Removed: a session is the scope `newSession` or `fork` ran in, and its id is sealed (decision 29) | The same | removed |
| `SurrealSession#forkSession` | `session.fork`: a new session with this one's selection, variables and authentication, in the caller's scope, under `Capability.Sessions` | `await session.fork()` | done |
| `SurrealSession.of` | Removed: a session id is sealed and a session is made only by `newSession` or `fork` (decision 29) | The same | removed |
| `SurrealSession#use` | `session.use({ namespace, database })` | `await session.use({ namespace, database })` | done |
| `SurrealSession#namespace`, `SurrealSession#database` | `session.namespace`, `session.database`: an `Effect` of what the server answered `use`, its defaults included | `await session.namespace()`, `await session.database()` | done |
| `SurrealSession#set`, `SurrealSession#unset` | `session.set(name, value)`, `session.unset(name)` | `await session.set(name, value)`, `await session.unset(name)` | done |
| `SurrealSession#parameters` | `session.variables`: an `Effect` of the session's variables, the SDK's own copy (N16) | `await session.variables()` | done |
| `SurrealSession#signin`, `SurrealSession#signup` | `session.signin(credentials)`, answering `Tokens` that are `Redacted` | `await session.signin({ username, password })`, with strings, answering its own `Tokens`, an `AccessToken` and a `RefreshToken` that never print | done |
| `SurrealSession#authenticate` | `session.authenticate(AccessToken(...))` | `await session.authenticate(token)`, a string or the `AccessToken` a sign-in gave | done |
| `SurrealSession#authenticate(tokens)`, which exchanged a refresh token and answered `Tokens` | `session.refresh({ access, refresh })`, answering the new `Tokens`; `authenticate` takes an `AccessToken` only | `await session.refresh({ access, refresh })` | done |
| `SurrealSession#invalidate` | `session.invalidate` | `await session.invalidate()` | done |
| `SurrealSession#accessToken` | `session.accessToken`, the token the transport holds for the session; `session.tokens` to read and watch the pair | `await session.accessToken()`; `session.tokens()`, `session.tokensChanges()` | done |
| `SurrealSession#isValid`, `SurrealSession#session` | `session.closed`, an `Effect` that is `true` once the session was detached; `session.id`, the sealed `SessionId`, `undefined` for the connection's own session | `await session.closed()`; `session.id` | done |
| `SurrealSession#revoke`, `SurrealSession#reset` | `session.revoke(tokens?)`, by default the tokens the client holds, sending nothing when there is no refresh token where 2.2.2 throws; `session.reset`, cleared once the server has answered | `await session.revoke(tokens?)`, `await session.reset()` | done |
| `SurrealSession#subscribe` (`auth`, `using`) | `Stream.runForEach(session.tokens.changes, ...)` and `Stream.runForEach(session.using.changes, ...)`: the value now, then each change, a restore's and a renewal's included. Nothing to publish to (decision 35) | `for await (const tokens of session.tokensChanges())`, `for await (const selected of session.usingChanges())` | done |
| `SurrealSession#withSignal`, `SurrealRequestScope#withSignal` | Interruption | `{ signal }` on each call | removed |
| `SurrealQueryable#auth` | `auth({ decoder })`: the session's `$auth` record | `await db.auth(options?)` | done |

A new session starts independently. Select both the namespace and the database. On a server requiring sign-in, pass its own provider. The examples use `credentials` for the same local username and password as the connection example: a `Redacted` password in the Effect API, a string in the facade. To inherit the current selection, variables and authentication, use `fork`.

```ts
// Effect
Effect.scoped(
    Effect.gen(function* () {
        const db = yield* Surreal;
        const other = yield* db.newSession({
            namespace: Namespace("app"),
            database: Database("b"),
            auth: Auth.provider(Effect.succeed(credentials)),
        });
        yield* other.set("tenant", "b");
        return yield* other.query("RETURN $tenant");
    }),
);

// Promise
await using other = await db.newSession({ namespace: "app", database: "b", auth: credentials });
await other.set("tenant", "b");
await other.query("RETURN $tenant");
```

Code written against `Surreal` runs on a session through `Surreal.withSession(session)`, a pipeable: inside it `Surreal` is that session, and what only the connection has (`newSession`, `status`, `version`, `health` and the transfers) is the connection's. So one connection carries a session for each namespace, database and principal, and a library that knows only `Surreal` runs on whichever it is handed. In the Promise API it is `session.runEffect(program)`.

```ts
// Effect
const tenantOf = Effect.flatMap(Effect.service(Surreal), (surreal) => surreal.query("RETURN $tenant"));

Effect.scoped(
    Effect.gen(function* () {
        const db = yield* Surreal;
        const other = yield* db.newSession({
            namespace: Namespace("app"),
            database: Database("b"),
            auth: Auth.provider(Effect.succeed(credentials)),
        });
        yield* other.set("tenant", "b");
        return yield* tenantOf.pipe(Surreal.withSession(other));
    }),
);

// Promise
await using other = await db.newSession({ namespace: "app", database: "b", auth: credentials });
await other.set("tenant", "b");
await other.runEffect(tenantOf);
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
| `SurrealQueryable#query` | `db.query(text, { bindings, decoder })`: one answer per statement. The text is a string or a `BoundQuery`. A list of texts and `BoundQuery`s, `db.query([a, b])`, is one request, a batch, as in 2.2.2; an empty input is refused with `SurrealEncodeError`; a name bound twice to one value is sent, where 2.2.2 refused it | `await db.query<[Person[]]>(text, bindings)`, as in 2.x, `await db.query(text, bindings, { decoder })`, and `await db.query([a, b])` | done |
| A typed query | `db.execute(statement, ...args)`, for a `statement({ text, bind, decode, classify })` (decision 11) | `await db.execute(statement, [args])`: the arguments are a tuple, so that the options can follow | done |
| `SurrealQueryable#select` | `db.select(what, { decoder })` | `await db.select<T>(what)`, as in 2.x, or `await db.select(what, { decoder })` | done |
| `SurrealQueryable#create` | `db.create(what, { content, decoder })` | `await db.create<T>(what).content(data)`, as in 2.x, or `await db.create(what, { content, decoder })` | done |
| `SurrealQueryable#insert` | `db.insert(into, { content, decoder })` | `await db.insert<T>(into, data)` and `await db.insert<T>(data)`, as in 2.x, or `await db.insert(into, data, { decoder })`. Without a table each record must have an `id`, and goes in the table of its id | done |
| `SurrealQueryable#update` | `db.update(what, { content, decoder })` | `await db.update<T>(what).merge(data)`, as in 2.x, or `await db.update(what, { content, decoder })` | done |
| `SurrealQueryable#upsert` | `db.upsert(what, { content, decoder })` | `await db.upsert<T>(what).content(data)`, as in 2.x, or `await db.upsert(what, { content, decoder })` | done |
| `SurrealQueryable#delete` | `db.delete(what, { decoder })`: answers what it deleted, as 2.x does; `output` asks for another answer | `await db.delete<T>(what)`, as in 2.x, or `await db.delete(what, { decoder })` | done |
| `SurrealQueryable#relate` | `db.relate(from, edge, to, { content, decoder })`, one `RecordId` on each side. 2.x's lists of `from` and `to` are kept: `db.relate([a, b], new Table("knows"), [c])` makes an edge from each to each, in a table, and answers the list | `await db.relate<T>(from, edge, to, data)`, as in 2.x, or `await db.relate(from, edge, to, data, { decoder })` | done |
| `SurrealQueryable#run` | `db.run(name, args, { decoder })` on a client, a session or a transaction. A session sends the server's own `run`; a transaction sends the call as one statement in the transaction, as 2.2.2 did | `await db.run<T>(name, args)`, as in 2.x, or `await db.run(name, args, { decoder })`, on a client, a session or a transaction | done |
| `SurrealQueryable#run(name, version, args)` | `db.run(name, args, { functionVersion })`. Use versions only for models or silo functions. | `await db.run(name, version, args)`, as in 2.x, or `await db.run(name, args, { functionVersion })` | done |
| `SurrealQueryable#gql` | `gql(text, { bindings, decoder })`, with the forms and the answer of `query` | `await db.gql(text, bindings?, options?)` | done |
| `SurrealQueryable#gql(...).responses()` | `gqlAnswers(text, { bindings })`: each statement's result or the server's failure for it, as `queryAnswers` gives for SurrealQL | `await db.gqlAnswers(text, options?)` | done |
| `SurrealSession#pgsql`, `SurrealSession#mysql` | `pgsql(statements, { variables, ...options })` and `mysql`, answering `SqlResult`; `SurrealUnsupportedFeatureError` before 4.0 | `await session.pgsql(statements, options?)`, `await session.mysql(...)` | done |
| `SurrealQueryable#api`, `SurrealApi#*` (`header`, `invoke`, `get`, `post`, `put`, `delete`, `patch`, `trace`) | `db.api<Paths>({ prefix, headers })`, then `api.get(path, { headers, query, value, decoder })`, `api.post(path, { body, ... })` and the others, each an `Effect`. A body is the option `body`, a prefix the option `prefix`. `header(name, value)` gives a new value and leaves the old one as it was. A body is `unknown` unless the call has a `decoder`. Over HTTP, 2.x sent each call to the `/api` endpoint, which needs no right to run a query: in 3.0 that is `db.api({ endpoint: true })`, under `Capability.Endpoints`; without it the call is `api::invoke` on every transport | `await db.api<Paths>().get(path, { value: true })`, the same options and `signal`, `timeout` | done |

### Builder methods

Every 2.x builder is a `DispatchedPromise`. In the Effect API the call itself returns an `Effect`, and a builder's chain becomes the options of the record operation. In the facade, `select`, `create`, `update`, `upsert`, `insert`, `delete`, `relate`, `run` and `query` return a builder that sends its call when it is first awaited, as 2.x's did, and each chain method sets one option: `` db.select(person).fields("name").where(surql`age >= ${18}`).limit(10) `` sends what `` db.select(person, { fields: ["name"], where: surql`age >= ${18}`, limit: 10 }) `` sends. Data given in a position of its own is taken as 2.x took it: `db.insert(table, data)`, `db.insert(data)`, `db.relate(from, edge, to, data)` and `db.query(text, bindings)`, each with the options after it. The data is always the data, whatever keys it has: a field or a binding named `timeout` or `content` is sent as one. A type given to a call, `db.select<Person>(table)`, or carried by a typed table, types the answer as 2.x's did, and nothing checks it; a `decoder` checks it. In the Effect API the options are `` db.select(person, { fields: ["name"], where: surql`age >= ${18}`, limit: 10 }) ``, where `surql` makes only the condition. A clause the options do not have, `ORDER BY` here, is written in SurrealQL and run with `query`:

```ts
// Effect
const [adults] = yield* db.query(
    surql`SELECT name FROM person WHERE age >= ${18} ORDER BY name LIMIT ${10}`,
    { decoder: Schema.Tuple([Schema.Array(Schema.Struct({ name: Schema.String }))]) },
);

// Promise
const [adults] = await db.query(
    surql`SELECT name FROM person WHERE age >= ${18} ORDER BY name LIMIT ${10}`,
    undefined,
    { decoder: Schema.Tuple([Schema.Array(Schema.Struct({ name: Schema.String }))]) },
);
```

Each value in `surql` is a binding, never text. The table below says which clauses are options.

The builders are `SelectPromise`, `CreatePromise`, `InsertPromise`, `UpdatePromise`, `UpsertPromise`, `DeletePromise`, `RelatePromise`, `RunPromise`, `Query`, `AuthPromise`, `ApiPromise`, `ExportPromise`, `ExportModelPromise`, `ImportPromise` and `ManagedLivePromise`. Each 2.x member below is mapped once, for every builder that has it. Most clauses are options of the record operation; what is not built yet says so, and each member's state is its row of `v3/PARITY.md`.

| 2.x member | Builders | Effect API | Promise facade |
| --- | --- | --- | --- |
| `then`, `catch`, `finally`, `Symbol.species`, `Symbol.toStringTag` | `DispatchedPromise` | Removed: an operation returns an `Effect` (decision 9) | The builder of a record operation, `run` and `query` is a Promise that sends its call when it is first awaited; what its `then` gives is a native Promise. Every other method returns a native Promise |
| `as` | every builder but `ManagedLive` | Removed on purpose (decision 30): a call runs as its session. Another identity is another session (`newSession` or `fork`, then `signin`), or over HTTP a client of its own with that identity's `auth` | The same |
| `json` | every builder that has it | `jsonify(answer)`, re-exported by `@surrealdb/effect` | `.json()` on a builder, or `jsonify(answer)` |
| `signal` | every builder but `ManagedLive` | Interruption | `.signal(signal)` on a builder, or `{ signal }` |
| `requestTimeout`, `timeout` | `requestTimeout` on every builder but `ManagedLive`; `timeout` on the record builders | `timeout`, SurrealQL's `TIMEOUT`, is `serverTimeout`, a `Duration`, in the options of each record operation. A longer limit, or none, for some calls is `Surreal.withRequestTimeout(limit)` around them (decision 19); `Effect.timeout` can only shorten | `.requestTimeout(ms)` on a builder, `0` for none, and `.timeout(duration)`, which is `serverTimeout`. In the options, `{ requestTimeout }`, `serverTimeout`, and `{ timeout }`, which is not SurrealQL's: it abandons the call on the client after that many milliseconds |
| `retry` | `Create`, `Delete`, `Insert`, `Relate`, `Run`, `Update`, `Upsert`, `Query` | `Effect.retry` around the call. A written call is never sent again by the SDK unless the connection is made with `resendPending: true` (decision 17) | A loop of the caller's own |
| `content` | `Create`, `Update`, `Upsert` | `content` in the options | `.content(data)` on a builder, or `content` in the options |
| `merge`, `replace`, `patch` | `Create` (`patch`), `Update`, `Upsert` | `merge`, `replace` or `patch` in the options, as `content` is: one way of writing a record, so two of them do not compile | The chain's `.merge`, `.replace` and `.patch`, or the options. After one of the four, the chain has no other |
| `where`, `fields`, `value`, `start`, `limit`, `fetch` | `Select`; `where` also on `Update` and `Upsert`; `where`, `fields`, `value` and `fetch` also on `ManagedLive` | Options of `select`: `where` a `BoundQuery` made with `surql`, the others plain values; `where` in the options of `update` and `upsert`; `live`'s `where`, `select` (`{ fields }` or `{ value }`) and `fetch` | The chain of `select`, and `.where` on `update` and `upsert`, as in 2.x: `where` takes a `BoundQuery` or 2.x's expressions, such as `eq("age", 18)`, written before the call is sent. Or the options. `live`'s are options |
| `output` | `Create`, `Delete`, `Insert`, `Relate`, `Update`, `Upsert` | `output` in the options: `"none"`, `"null"`, `"diff"`, `"before"` or `"after"`. `delete` answers what it deleted by default, as 2.x does | `.output(...)` on a builder, or the option |
| `version` | `Create`, `Delete`, `Insert`, `Relate`, `Select` | `version`, a `DateTime`, in the options of `select`, `create` and `insert`. `delete` and `relate` have no `VERSION` clause, and the option does not compile there | `.version(...)` on the builders of `select`, `create` and `insert`, or the option |
| `relation`, `ignore` | `Insert` | `relation: true` or `ignore: true` in the options of `insert` | `.relation()` and `.ignore()` on `insert`'s builder, or the options |
| `unique` | `Relate` | Removed: in 2.2.2 it had no effect (`v3/DEFECTS.md` D38). Enforce uniqueness with a unique index in SurrealQL; the option does not compile | The same |
| `args`, `returns` | `Run` | `run(name, args, { decoder })`; the arguments are checked by a typed statement's `bind` (decision 11) or by the caller before the call | `.args(schema)` checks the arguments with a Standard Schema before anything is sent and sends what it gives, rejecting with `SurrealEncodeError`; `.returns(schema)` is the option `decoder` |
| `diff` | `ManagedLive` | `LIVE SELECT DIFF` through `query`; `live` gives whole records | The same |
| `compile` | every builder that has it | `surql` builds a `BoundQuery` that holds the text and its bindings | The same |
| `rows`, `stream` | the record builders, `Run`, `Auth`, `Api` | Removed on a record operation (decisions 9 and 30): `queryRows(text, { decoder })` or `queryStream(text)` on the statement's text, under `Capability.Streaming` | `for await (const row of db.queryRows(text))` |
| `rows` | `Query` | `queryRows(query, { decoder })`, a `Stream` of rows; under `Capability.Streaming` | `for await (const row of db.queryRows(query))` |
| `header`, `query`, `response`, `value` | `Api` | The options `headers`, `query`, `decoder` and `value: true` of the call. `value` fails with `SurrealUnsuccessfulApiError` on a status outside 200 to 299; only a successful body is decoded, and `ok` on the response says which it is | The same |
| `request` | `Api` | The option `request`, a schema the body must pass before it is sent; a refused body fails with `SurrealEncodeError` | The same |
| `progress` | `Export`, `ExportModel`, `Import` | `{ progress }` in the options of `import`, `export` and `exportModel` | The same |
| `raw` | `Export`, `ExportModel` | `exportStream(options)` and `exportModelStream(options)`, a `Stream` of the bytes | `for await (const bytes of db.exportStream())` |
| `trace` | `Query` | `queryTraced(text, { bindings, kinds })`: each statement's answer with its `QueryTrace`; `SurrealUnsupportedFeatureError` before 4.0. On a stream, `queryStream(text, { trace: kinds })`: each chunk's `trace` | `await db.queryTraced(text, options?)` |
| `collect` | `Query` | `query(text, { bindings, decoder })`, every statement's result; the caller indexes the list where 2.2.2 picked statements by index | `await db.query(text).collect(...indexes)`, as in 2.x, or `await db.query(text, options?)` |
| `statements` | `Query` | `queryStatements(query, options)`, a `Stream` of each statement once it is final; under `Capability.Streaming` | `for await (const statement of db.queryStatements(query))` |
| `inner`, `dispatch` | `Query` | Removed: the caller holds the text or `BoundQuery` it passed, and there are no thenable builders (decision 9) | Removed: the caller holds the text it passed, and a builder sends its call when it is awaited |
| `stream` | `Query` | `queryStream(query)`, a `Stream` of every statement's chunks; under `Capability.Streaming` | `for await (const chunk of db.queryStream(query))` |
| `responses` | `Query` | `queryAnswers(query)`: one answer per statement, a failed one in its place | `await db.query(query).responses(...indexes)`, as in 2.x, on a query without a decoder; or `await db.queryAnswers(query)` |
| `next`, `return`, `throw`, `Symbol.asyncIterator`, `Symbol.asyncDispose` | `StreamView` | An Effect `Stream` | An async iterable: leaving the loop ends the stream |

### Reusing a row iterable

In 2.2.2, `db.query(sql).rows()` returned a single iterator. In the 3.0
Promise API, `db.query(sql).rows()`, `.stream()` and `.statements()` give
the iterables of `queryRows`, `queryStream` and `queryStatements` with the
query's text, bindings and chain, and each loop over one starts its own
query. Creating the iterable sends nothing. For a connected client `db` with
streaming support, try this read-only example.

```js
const rows = db.queryRows(
    "SELECT VALUE n FROM [{n:1}, {n:2}, {n:3}] ORDER BY n;",
);
for await (const n of rows) {
    console.log(n); // 1
    break;
}
for await (const n of rows) console.log(n); // 1, 2, 3 from a new query
```

A second execution can see newer data or repeat side effects. To reuse
the same answer, read it once and keep the result. A break closes the
iteration. If a request is still running the transport may send a
cancellation. Verify the outcome of a write independently.

Two limits matter for slow readers. `bufferRows` lets a cooperative row
producer wait for space. The WebSocket transport's `streamBuffer` limits
queued chunks per query (1,024 by default). If the socket outruns that
limit the stream fails with `broken-stream`. These are counts, not byte
limits. See the [row](packages/tests/surrealdb/unit/client/operations.test.ts)
and [socket](packages/tests/surrealdb/unit/transport/routing.test.ts) tests.

### Custom API endpoints

`api<Paths>()` gives the calls of the endpoints a database defines with `DEFINE API`, typed by their paths. 2.x's builder methods are options, and a body is `unknown` unless the call has a `decoder`:

```ts
type Paths = { "/users": { get: [undefined, ReadonlyArray<{ readonly name: string }>] } };
const Users = Schema.Array(Schema.Struct({ name: Schema.String }));

// Effect
const users = yield* db.api<Paths>().get("/users", { decoder: Users, value: true });
// Through the /api endpoint, as 2.x did over HTTP: no right to run a query is needed
const same = yield* db.api<Paths>({ endpoint: true }).get("/users", { decoder: Users, value: true });

// Promise
const listed = await db.api<Paths>().get("/users", { decoder: Users, value: true });
```

### Function calls

Use `db.run("string::len", ["hello"])` on a client, a session or a transaction. On a client or a session it sends the server's own `run` and decodes one answer. In a transaction it sends the call as one SurrealQL statement in that transaction, `name(args)`, each argument a binding, as 2.2.2 did, so its writes commit and roll back with the transaction. Omit the version for built-ins and user functions. For a model on a supporting server use a dotted numeric version. A silo version has three numeric components.

```ts
// Effect
const answer = yield* tx.run("fn::write", [value], { decoder: Schema.Number });

// Promise
const written = await tx.run<number>("fn::write", [value]);
const scored = await db.run<number>("ml::score", "1.0.0", [input]);
```

In the Promise facade, `RunPromise#args` and `RunPromise#returns` are as in 2.2.2: `.args(schema)` checks the arguments with a Standard Schema before anything is sent, sends what the schema gives, and rejects with `SurrealEncodeError` when it refuses them; `.returns(schema)` checks the answer, as the option `decoder` does.

### Data before options in the Promise API

**Breaking change for code written against an earlier 3.0 alpha.** The Promise API takes 2.x's data as its own argument, and the options after it, in every form: `query(text, bindings, options)`, `gql(text, bindings, options)`, `insert(table, data, options)`, `insert(data, options)` and `relate(from, edge, to, data, options)`. An object in the data's place is always the data. An alpha call that gave its options there still compiles, and now sends them as data:

- `query(text, { bindings, decoder })` binds `$bindings` and `$decoder` and decodes nothing. Write `query(text, bindings, { decoder })`.
- `query(text, { signal })` binds `$signal`. Write `query(text, undefined, { signal })`.
- `insert(table, { content: [...] })` inserts one record with a field named `content`. Write `insert(table, [...])`.
- `relate(from, edge, to, { content, output })` writes both as fields of the edge. Write `relate(from, edge, to, content, { output })`.

`create`, `update` and `upsert` have no data argument, in 2.x or now. They take the record's data from a chain method, `db.update(id).merge(data)`, as in 2.x, or from the option of the same name, `db.update(id, { merge: data })`, as in the alphas and the Effect API. The options take one of `content`, `merge`, `replace` and `patch`, and the chain of options that write the record has none of the four methods: `db.update(id, { merge: data }).content(other)` does not compile.

The Effect API is unchanged: its data stays `bindings` or `content` in the options.

## Transactions

### Session cleanup from alpha.15

Earlier alphas could leave an unwanted session attached when a caller
interrupted `newSession()` while a request timeout was active. During a
reconnect a queued attach could also run after the caller had left.
Close the old client before upgrading. The new client cannot release an
unknown session held by an earlier connection.

Keep using the same Effect scopes and Promise cleanup. WebSocket owns
the deadline for a timed attach, including the wait for reconnect. A
timeout before dispatch reports `sent: false`. After dispatch a successful
late reply triggers one detach. A refused attach needs no detach.

Custom session transports can implement `attachWithTimeout(limit)` when
they can withdraw an unsent call, report delivery and handle late replies.
Without it the client tracks a timed attach in the connection scope and
detaches a successful late result. The client cannot tell how a custom
transport queues its own work. Keep the connection open until cleanup
can finish. Resource cleanup does not roll back application writes.

### Early exits in a batch from alpha.14

On 3.3.5 a `RETURN` inside a branch can commit the writes that precede it
and skip the rest. An earlier SDK can report success with fewer results
than expected. Check stored state independently before resubmitting
a write after a short reply.

For a value, write `IF $ready { 1 } ELSE { 0 }`. To reject the whole
transaction, use `THROW`. A write output clause such as `UPDATE job:one
SET active = true RETURN AFTER` still returns that write’s result.

On both APIs, `transaction([...])` rejects a detected nonterminal block
return before sending a batch to an older server. The error is
`SurrealEncodeError` with the input index. A negotiated 4.x HTTP or
WebSocket connection keeps the newer nested behavior. A transport
without a known version uses the conservative check. This can reject a
branch that would never execute. The check includes a branch in a
calculation, function argument, projection or filter. Use a branch
value in a `SELECT` even if the same expression worked on a literal
input. The existing rule for a top-level
`RETURN` before more work applies on every version.

The SDK checks statement boundaries. It cannot establish the meaning
of every expression in authored SurrealQL. A raw `query` that supplies
its own `BEGIN` and `COMMIT` follows the server’s rules. Test that text
on the actual deployment version.

### Interactive transactions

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

With `retryConflicts`, the body runs again in a new transaction. Enable it only when the whole body is safe to repeat (decision 37). Keep a statement's classified error intact and give each distinct failure its own object. The SDK associates it with the server conflict reported for that call in that attempt. A failure reused for a different cause is ambiguous. Errors created by the body require an application decision. When the commit outcome is unknown, check durable state before retrying.

| 2.x | Effect API | Promise facade | Status |
| --- | --- | --- | --- |
| `SurrealSession#beginTransaction`, `SurrealRequestScope#beginTransaction` | `withTransaction(body, { retryConflicts })`. The handle cannot leave the body, and a call on it after the body ends fails with `SurrealUsageError` (decision 33) | `withTransaction(async (tx, signal) => ..., options)` | done for the session |
| `SurrealTransaction#commit` | Removed: the transaction commits when the body succeeds | Removed: it commits when the body's Promise resolves | removed |
| `SurrealTransaction#cancel` | Removed: the transaction is cancelled when the body fails or is interrupted | Removed: it is cancelled when the body's Promise rejects or the call is aborted | removed |
| `SurrealTransaction#withSignal`, `TransactionOptions.signal` | Removed: interruption | `{ signal }` | removed |
| `SurrealSession#transaction`, `SurrealRequestScope#transaction` | `transaction(queries, { retryConflicts })`: one request wrapped in `BEGIN` and `COMMIT`, which works over HTTP | `await db.transaction(queries, options)` | done for the session |
| `TransactionOptions.retry` | `retryConflicts`, a `Schedule` of conflicts | `retryConflicts: true`, `false` or 2.x's `RetryOptions`, each field with 2.x's default; a `Schedule` also works | done |
| `TransactionOptions.requestTimeout` | Apply `Surreal.withRequestTimeout(limit)` to `transaction`, `withTransaction` or a call in its body. This replaces the per-request deadline. Use `Effect.timeout` for a time limit on the whole operation. | Pass `{ requestTimeout: limit }` to `transaction` or `withTransaction`. A separate `timeout` or `signal` can stop waiting earlier. | done |
| `TransactionOptions.as` | Removed: a call has no identity of its own. Sign a session in as the other identity, `fork` then `signin`, and run `withTransaction` on it; over HTTP, a client of its own with that identity's `auth` | The same, with `fork()` and `signin()` | removed |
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
| `SurrealQueryable#liveOf` | `liveOf(LiveQueryId(...), options)`; never restarted | `await db.liveOf(id, options)`, the id a string | done |
| `ManagedLivePromise#fetch` | `live(what, { fetch: ["friend", "friend.owner"] })`: each name a field path, its parts split at `.`, each a name written as an escaped identifier, a name already delimited, or `*`, with any of `[n]`, `[*]` and `[$]` after it; any other name fails `live` with `SurrealEncodeError` before anything is sent. 2.2.2 wrote `FETCH type::fields($names)`, which a SurrealDB 4.x server refuses in a live query; 3.0's form works on every supported server | `await db.live(what, { fetch })` | done |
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

First narrow a caught value with `isSurrealError(value)`, available from
both entries. Then `deliveryOf(error)` reports what the driver knows.

- `never-sent` means the driver did not dispatch this operation.
- `outcome-unknown` means that the driver cannot establish the outcome.
  Read the database independently before considering a retry.
- `answered` means the server replied. The reply itself can be a failure.

Starting with alpha.12 a specialized `SurrealAuthenticationError` keeps
the original typed refusal in `serverError` when the SDK maps one.
`details` still exposes the sign-in reason when supplied. The original
error keeps its kind, code, statement, details and cause when available.
The kind names the decoded error class, which can use a legacy numeric
code when the wire omits a kind. The original error is non-enumerable.
Errors constructed directly without an
original refusal need not have it. Inspect only the fields you need.
An unclassified server response stays unclassified, even if its message
resembles an expiry error.

| 2.x | 3.0, in both APIs | Status |
| --- | --- | --- |
| `SurrealError` | `SurrealError`, the union of every tag | done |
| `ServerError`, `ErrorKind` | `ServerFailure`, the server's ten tags | done |
| `ValidationError` | `SurrealValidationError` | done |
| `ConfigurationError` | `SurrealConfigurationError` | done |
| `ThrownError` | `SurrealThrownError` | done |
| `QueryError` | `SurrealQueryError`. Its `timeout` is `timeoutOf(error)`, a `Duration` or `undefined` | done |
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
| `ExpressionError` | `SurrealExpressionError`. The Effect API's `expr` fails with it, and nothing throws; the facade's `expr` throws it, as 2.x threw `ExpressionError` | done |
| `SchemaValidationError` | `SurrealDecodeError` | done |
| `UnsupportedFeatureError` | Removed: a missing capability does not compile | removed |
| `UnsupportedEngineError` | Removed: a transport is chosen in code | removed |
| `ReconnectIterationError` | Removed: reconnecting is a `Schedule` | removed |
| `ResponseError` | Removed: a deprecated alias of `ServerError` | removed |
| `PublishError` | Removed: there is no event publisher | removed |
| `UnsuccessfulApiError` | `SurrealUnsuccessfulApiError`, with `path`, `method`, `status`, `headers` and `body` | done |
| `parseRpcError`, `RpcErrorObject` | The transport turns server reports into tagged errors internally (decision 25). | removed |
| `RpcErrorCause` | The wire cause type remains exported. The error's `cause` is a read-only `ServerErrorCause` with its own cause chain. | done |
| `ImportError` | `SurrealImportError`: `failures`, the first hundred, and `failed`, the count | done |
| `UnexpectedConnectionError` | `SurrealConnectError` carries the original failure in `cause`. | done |
| `MissingNamespaceDatabaseError` | Record credentials require the namespace and database (decision 27). For a system user or bearer key, a database without a namespace fails before sending with `SurrealEncodeError` at `namespace`. | removed |
| `InvalidSessionError` | `SurrealUsageError` with `reason: "session-closed"` | done |
| `SurrealSqonError` | `SurrealEncodeError` for a refused value or `SurrealProtocolError` with `reason: "unreadable-frame"` for a frame the codec cannot read | done |

## Functions and values

The new `Float` value lets a binding request the database float `2f` with `new Float(2)`. A plain `2` remains an integer. CBOR decoding still returns primitive numbers by default. Opting into `preserveIntegralFloats` changes the decoded shape. Update each result schema before enabling it. Consumers expecting primitive numbers, including generated Kit rc.7 schemas and the corresponding ORM fields, should keep the default until they accept wrapped values. Plain JSON cannot preserve the integer/float distinction.

The value classes and the codecs come from `@surrealdb/sqon`, and the core re-exports them. The core re-exports every export of sqon (`export *` in `packages/sdk/src/index.ts`). `@surrealdb/effect/schema` has a schema for `DateTime`, `Decimal`, `Duration`, `FileRef`, the geometries, `Range`, `RecordId`, `RecordIdRange`, `StringRecordId`, `Table`, `Uuid` and the sized numbers.

| 2.x | Effect API | Promise facade | Status |
| --- | --- | --- | --- |
| `surql` | `surql`: each value is a binding, and a `BoundQuery` inside it is spliced in | The same | done |
| `BoundQuery` | `BoundQuery`, an immutable value | The same | done |
| `mergeBindings` | `mergeBindings(target, source)`, an `Effect` of the merged bindings that fails with `SurrealEncodeError` on a name both hold; it no longer changes `target` | The same | done |
| `expr` | `expr(expression)`, an `Effect` of a `BoundQuery` that fails with `SurrealExpressionError` | `expr(expression)`, the `BoundQuery` at once, as in 2.x; it throws `SurrealExpressionError` | done |
| `raw` | `raw(text)` | The same | done |
| `eq`, `eeq`, `ne`, `gt`, `gte`, `lt`, `lte`, `contains`, `containsAny`, `containsAll`, `containsNone`, `inside`, `outside`, `intersects`, `matches`, `knn`, `between`, `and`, `or`, `not` | The same names | The same | done |
| `escapeIdent`, `escapeNumber`, `escapeIdPart`, `escapeRangeBound` | Re-exported from `@surrealdb/sqon`. `escapeNumber`, `escapeIdPart` and `escapeRangeBound` follow the server's key rules: a string key that begins with a digit or is a keyword is bare, as the server prints it (`t:8pkgf59qqokxbqjtured`, `t:select`), where 2.x delimited it, but for a `d`, `s`, `u` or `r`, alone or after digits (`t:⟨d⟩`, `t:⟨1d⟩`), which 2.x servers misread inside `r"…"` | The same | done |
| `equals`, `jsonify`, `toSurqlString`, `toSurrealqlString` | Re-exported from `@surrealdb/sqon` | The same | done |
| `s`, `d`, `r`, `u` | The same tags. `d`, `r` and `u` now write each value in its own slot, where 2.2.2 wrote them all into the first; `s` takes text, numbers, bigints and booleans, so a `null` or `undefined`, which 2.2.2 dropped, does not compile | The same | done |
| `isVersionSupported` | Kept as 2.2.2 has it (decision 8) | The same | done |
| `queryParams`, `applyDiagnostics`, `dedupeTrace` | `queryParams(query, method, options)` is kept, as an `Effect` of the parameters that fails with `SurrealEncodeError` on a binding conflict. `applyDiagnostics`: each RPC call runs in its own span, `surrealdb.rpc.<method>`, read by any `Tracer` the program provides (decision 38). `dedupeTrace`, kept | The same | done |
| `framesToChunks` | Removed: frames are read into chunks inside the WebSocket transport | Removed | removed |

## Settings with no 2.x call

These 2.x option groups have no call of their own. `CodecOptions`, `CborCodecOptions`, `ShapedCodecOptions` and `TextCodecOptions` are re-exported from `@surrealdb/sqon`; `ServerErrorOptions` is `ServerFields`, the fields of each error class; `SqlOptions` are the options of `pgsql` and `mysql`, the call's `variables` among them. `RequestOptions` is removed: its signal is an interruption (decision 9), and its stream is `queryRows` or `queryStream`. `CredentialedRequestOptions` is removed: a call carries no credentials of its own (decision 30). `SqlExportOptions` and `MlExportOptions` are the options of `export` and `exportModel`, each field read by its name.

## Every other export

The exports of 2.x that are not called: classes, types and constants. Each has the same form in both APIs; the facade's entry re-exports the errors, and everything else is imported from the core entry. The form is the one `v3/PARITY.md` gives.

| 2.x | 3.0 | Status |
| --- | --- | --- |
| `SqonError` | Re-exported from `@surrealdb/sqon` | done |
| `InvalidDateError` | Re-exported from `@surrealdb/sqon` | done |
| `InvalidRecordIdError` | Re-exported from `@surrealdb/sqon` | done |
| `InvalidDurationError` | Re-exported from `@surrealdb/sqon` | done |
| `InvalidDecimalError` | Re-exported from `@surrealdb/sqon` | done |
| `InvalidNumberError` | Re-exported from `@surrealdb/sqon` | done |
| `InvalidTableError` | Re-exported from `@surrealdb/sqon` | done |
| `TextParseError` | Re-exported from `@surrealdb/sqon` | done |
| `ShapedFrameError` | Re-exported from `@surrealdb/sqon` | done |
| `InvalidRegexError` | Re-exported from `@surrealdb/sqon` | done |
| `UnsupportedValueError` | Re-exported from `@surrealdb/sqon` | done |
| `WireValueError` | Added: re-exported from `@surrealdb/sqon`. A subclass of `UnsupportedValueError`, thrown by `CborCodec#encode` and `ShapedCodec#encode` before anything is written, with `reason`, `path`, `detail` and `at` | done |
| `wireRejections` | Added: re-exported from `@surrealdb/sqon`. The rules of the strict wire check, the one list `WireRejection` is read from | done |
| `WireRejection` | Added: re-exported from `@surrealdb/sqon` | done |
| `WirePath` | Added: re-exported from `@surrealdb/sqon` | done |
| `jsonOnlyWireRejections` | Added: re-exported from `@surrealdb/sqon`. The rules only the JSON codec has, which CBOR carries | done |
| `JsonOnlyWireRejection` | Added: re-exported from `@surrealdb/sqon` | done |
| `ValueCodec` | Re-exported from `@surrealdb/sqon` | done |
| `Jsonify` | Re-exported from `@surrealdb/sqon` | done |
| `BoundIncluded` | Re-exported from `@surrealdb/sqon` | done |
| `BoundExcluded` | Re-exported from `@surrealdb/sqon` | done |
| `Bound` | Re-exported from `@surrealdb/sqon` | done |
| `BigDecimal` | Re-exported from `@surrealdb/sqon` | done |
| `Future` | Re-exported from `@surrealdb/sqon` | done |
| `Geometry` | Re-exported from `@surrealdb/sqon` by `@surrealdb/effect`; `@surrealdb/effect/schema` has `GeometrySchema`, round-tripped over the protocol's vectors in `unit/client/schema-values.test.ts` | done |
| `GeometryCollection` | Re-exported from `@surrealdb/sqon` by `@surrealdb/effect`; `@surrealdb/effect/schema` has `GeometryCollectionSchema`, round-tripped over the protocol's vectors in `unit/client/schema-values.test.ts` | done |
| `GeometryLine` | Re-exported from `@surrealdb/sqon` by `@surrealdb/effect`; `@surrealdb/effect/schema` has `GeometryLineSchema`, round-tripped over the protocol's vectors in `unit/client/schema-values.test.ts` | done |
| `GeometryMultiLine` | Re-exported from `@surrealdb/sqon` by `@surrealdb/effect`; `@surrealdb/effect/schema` has `GeometryMultiLineSchema`, round-tripped over the protocol's vectors in `unit/client/schema-values.test.ts` | done |
| `GeometryMultiPoint` | Re-exported from `@surrealdb/sqon` by `@surrealdb/effect`; `@surrealdb/effect/schema` has `GeometryMultiPointSchema`, round-tripped over the protocol's vectors in `unit/client/schema-values.test.ts` | done |
| `GeometryMultiPolygon` | Re-exported from `@surrealdb/sqon` by `@surrealdb/effect`; `@surrealdb/effect/schema` has `GeometryMultiPolygonSchema`, round-tripped over the protocol's vectors in `unit/client/schema-values.test.ts` | done |
| `GeometryPoint` | Re-exported from `@surrealdb/sqon` by `@surrealdb/effect`; `@surrealdb/effect/schema` has `GeometryPointSchema`, round-tripped over the protocol's vectors in `unit/client/schema-values.test.ts` | done |
| `GeometryPolygon` | Re-exported from `@surrealdb/sqon` by `@surrealdb/effect`; `@surrealdb/effect/schema` has `GeometryPolygonSchema`, round-tripped over the protocol's vectors in `unit/client/schema-values.test.ts` | done |
| `Interval` | Re-exported from `@surrealdb/sqon` | done |
| `IntervalParts` | Re-exported from `@surrealdb/sqon` | done |
| `PlainDate` | Re-exported from `@surrealdb/sqon` | done |
| `PlainTime` | Re-exported from `@surrealdb/sqon` | done |
| `RecordIdValue` | Re-exported from `@surrealdb/sqon` by `@surrealdb/effect`, as a type | done |
| `Regex` | Re-exported from `@surrealdb/sqon` | done |
| `F16` | Re-exported from `@surrealdb/sqon` by `@surrealdb/effect`; its value round-trips over the protocol's vectors in `unit/values/vectors.test.ts` | done |
| `F32` | Re-exported from `@surrealdb/sqon` by `@surrealdb/effect`; its value round-trips over the protocol's vectors in `unit/values/vectors.test.ts` | done |
| `I8` | Re-exported from `@surrealdb/sqon` by `@surrealdb/effect`; its value round-trips over the protocol's vectors in `unit/values/vectors.test.ts` | done |
| `I16` | Re-exported from `@surrealdb/sqon` by `@surrealdb/effect`; its value round-trips over the protocol's vectors in `unit/values/vectors.test.ts` | done |
| `I32` | Re-exported from `@surrealdb/sqon` by `@surrealdb/effect`; its value round-trips over the protocol's vectors in `unit/values/vectors.test.ts` | done |
| `SizedNumber` | Re-exported from `@surrealdb/sqon` | done |
| `SizedNumberKind` | Re-exported from `@surrealdb/sqon` | done |
| `U8` | Re-exported from `@surrealdb/sqon` by `@surrealdb/effect`; its value round-trips over the protocol's vectors in `unit/values/vectors.test.ts` | done |
| `U16` | Re-exported from `@surrealdb/sqon` by `@surrealdb/effect`; its value round-trips over the protocol's vectors in `unit/values/vectors.test.ts` | done |
| `U32` | Re-exported from `@surrealdb/sqon` by `@surrealdb/effect`; its value round-trips over the protocol's vectors in `unit/values/vectors.test.ts` | done |
| `U64` | Re-exported from `@surrealdb/sqon` by `@surrealdb/effect`; its value round-trips over the protocol's vectors in `unit/values/vectors.test.ts` | done |
| `Timestamp` | Re-exported from `@surrealdb/sqon` | done |
| `TimestampTuple` | Re-exported from `@surrealdb/sqon` | done |
| `Value` | Re-exported from `@surrealdb/sqon` | done |
| `FlatBufferCodec` | Re-exported from `@surrealdb/sqon` | done |
| `JsonCodec` | Re-exported from `@surrealdb/sqon`. Changed: `encode` makes the strict wire check of `CborCodec`, with the path to what fails it, and refuses `NaN` and the infinities too, which JSON has no form for: 2.x wrote a `Map` as an object, an `ArrayBuffer` as `{}`, an instance of another class, a function or a symbol as itself, and dropped a symbol key and a key named `__proto__`. A bigint is still written as itself, for a writer that puts it in the text as an integer. `decode` keeps a field that is NONE, as `undefined`, where 2.x dropped it. A datetime's text is read by the server's rule, with `useNativeDates` too | done |
| `BlockReader` | Re-exported from `@surrealdb/sqon` | done |
| `decodeRow` | Re-exported from `@surrealdb/sqon` | done |
| `ShapedBlock` | Re-exported from `@surrealdb/sqon` | done |
| `BLOCK_THRESHOLD` | Re-exported from `@surrealdb/sqon` | done |
| `ShapedCodec` | Re-exported from `@surrealdb/sqon` | done |
| `Columns` | Re-exported from `@surrealdb/sqon` | done |
| `MAX_COLUMNS` | Re-exported from `@surrealdb/sqon` | done |
| `MAX_DEPTH` | Re-exported from `@surrealdb/sqon` | done |
| `MAX_FIXED` | Re-exported from `@surrealdb/sqon` | done |
| `MAX_SHAPES` | Re-exported from `@surrealdb/sqon` | done |
| `MAY_BE_ABSENT` | Re-exported from `@surrealdb/sqon` | done |
| `MAY_BE_NULL` | Re-exported from `@surrealdb/sqon` | done |
| `NO_SLOT` | Re-exported from `@surrealdb/sqon` | done |
| `SHAPED_TAG` | Re-exported from `@surrealdb/sqon` | done |
| `SHAPED_VERSION` | Re-exported from `@surrealdb/sqon` | done |
| `deriveShape` | Re-exported from `@surrealdb/sqon` | done |
| `Kind` | Re-exported from `@surrealdb/sqon` | done |
| `kindOf` | Re-exported from `@surrealdb/sqon` | done |
| `ByteReader` | Re-exported from `@surrealdb/sqon` | done |
| `Slices` | Re-exported from `@surrealdb/sqon` | done |
| `Column` | Re-exported from `@surrealdb/sqon` | done |
| `Shape` | Re-exported from `@surrealdb/sqon` | done |
| `DynamicDecoder` | Re-exported from `@surrealdb/sqon` | done |
| `DynamicEncoder` | Re-exported from `@surrealdb/sqon` | done |
| `writeBlock` | Re-exported from `@surrealdb/sqon` | done |
| `writeRow` | Re-exported from `@surrealdb/sqon` | done |
| `TextCodec` | Re-exported from `@surrealdb/sqon` | done |
| `ApiRequest` | `ApiRequest`, the request `invoke` takes | done |
| `PathDef` | `PathDef`: a path's methods, each `[request body, response body]` | done |
| `DefaultPaths` | `DefaultPaths` | done |
| `SurrealQueryable` | `Queryable<R>`, shared by a session and a transaction's handle | done |
| `SurrealRequestScope` | Removed: it carried an `AbortSignal` for the calls of a session, and an `AbortSignal` is an interruption of the effect (decision 9) | removed |
| `SessionEvents` | `Session["tokens"]` and `Session["using"]`, each a `Transport.Subscribable`: `auth` is `tokens`, with `undefined` for 2.2.2's `null`, and `using` is `using` | done |
| `SurrealEvents` | `db.status`, `db.status.restored`, `db.status.failure` and `db.status.renewal`, each to read and to watch; `auth` and `using` are a session's `tokens` and `using` | done |
| `SurrealTransaction` | `TransactionHandle<Region>`, the handle a body of `withTransaction` is given | done |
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
| `RootAuth` | `Credentials` with `username` and a `Redacted` `password`; in the facade, `CredentialsInput`, the password a string or a `Secret` | done |
| `NamespaceAuth` | `Credentials` with `username`, a `Redacted` `password` and a `Namespace`; in the facade, each a string, and the password a `Secret` too | done |
| `DatabaseAuth` | `Credentials` with `username`, a `Redacted` `password`, a `Namespace` and a `Database`; in the facade, each a string, and the password a `Secret` too | done |
| `AccessSystemAuth` | `Credentials` with `username`, a `Redacted` `password` and an `AccessName` `access`; in the facade, each a string, and the password a `Secret` too | done |
| `AccessBearerAuth` | `Credentials` with an `AccessName` `access` and a `Redacted` `key`; in the facade, each a string, and the key a `Secret` too | done |
| `AccessRecordAuth` | `Credentials` with an `AccessName`, a `Namespace`, a `Database` and the method's `variables`. `namespace` and `database` are required: 2.2.2 takes the session's selection when they are absent | done |
| `SystemAuth` | `Credentials` with a `username` | done |
| `AccessAuth` | `Credentials` that name an `access`: a system user through an access method, a bearer key, or a record access | done |
| `AnyAuth` | `Credentials`: the system users, through an access method or not, a bearer key and the record access | done |
| `Token` | `AccessToken`, branded and `Redacted` (decision 29). The facade takes a string or its own `AccessToken`, a `Secret`, gives back its own, and `reveal` gives the text of one | done |
| `AuthOrToken` | `Auth`: `Auth.token(token)` or `Auth.provider(credentials)`; in the facade, `auth` takes credentials or a token string as 2.x did | done |
| `ProvidedAuth` | `ProvidedAuth`, what `Auth.provider`'s effect gives: `Credentials`, an `AccessToken`, or `undefined` for 2.2.2's `null`; in the facade, `ProvidedAuthInput`, each name, password, key and token a string | done |
| `AuthCallable` | `Auth.provider(effect)`, an `Effect` of a `ProvidedAuth`; it is given no session. In the facade, `auth: () => credentials` | done |
| `AuthCache` | Removed: a call carries no credentials of its own (`Call`; decision 30, as ruled at the second milestone review). 2.2.2 offered `.as()` only over HTTP; 3.0's HTTP layer has no sessions (decision 30), so there another identity is a client of its own, `Surreal.layerHttp` with that identity's `auth`. Over WebSocket it is `newSession` or `fork`, then `signin` | removed |
| `AuthResolverOnConnect` | `Auth.provider(effect)`: asked when the session is made, after a reconnect only when its token is no longer valid, and `expiryMargin` before its access token expires | done |
| `AuthResolverOnRequest` | Removed: a call carries no credentials of its own (`Call`; decision 30, as ruled at the second milestone review). 2.2.2 offered `.as()` only over HTTP; 3.0's HTTP layer has no sessions (decision 30), so there another identity is a client of its own, `Surreal.layerHttp` with that identity's `auth`. Over WebSocket it is `newSession` or `fork`, then `signin` | removed |
| `AuthResolver` | `Auth`: `Auth.provider(effect)` or `Auth.token(token)` | done |
| `AuthProvider` | `Auth` | done |
| `DiagnosticKey` | Removed: dropped on purpose by decision 38: spans replace the events | removed |
| `DiagnosticResult` | Removed: dropped on purpose by decision 38: spans replace the events | removed |
| `DiagnosticEvent` | Removed: dropped on purpose by decision 38: spans replace the events | removed |
| `Diagnostic` | Removed on purpose (decision 38): each operation and each RPC call runs in a span with its name, its duration and its exit | removed |
| `ExprCtx` | `ExprCtx`, with `def` and an optional `fail` | done |
| `Expr` | `Expr`, structural as in 2.x | done |
| `ExprLike` | `ExprLike` | done |
| `Version` | The same type, as 2.2.2 has it | done |
| `Values` | The facade's `Values<T>`, as 2.x's: `T`'s fields, each of its type, and any others, as the positional data of `insert` and `relate` and the chain's `content`, `merge` and `replace` take them. In the Effect API what is written is `unknown` content in the options; its shape is the caller's or its decoder's (decision 10) | done |
| `Output` | `Output`, from a fixed table | done |
| `Mutation` | `Mutation`, with `Writing<M>` allowing one way of writing at a time | done |
| `Nullable` | The same type, as 2.2.2 has it | done |
| `AnyRecordId` | A `RecordId` or a `StringRecordId`, written out in `RecordTarget` and `CreateTarget`; there is no alias, and `relate` and `live` take a `RecordId` only | done |
| `LIVE_ACTIONS` | `LIVE_ACTIONS`, a run-time list exported by the core and the Promise facade; `LiveAction` is derived from it (ruling 7). `LiveNotification` is `Transport.LiveNotification` only | done |
| `LiveResource` | `LiveResource`, `Table \| RecordId`: what `live` watches. 2.2.2 took a table only; a record is watched through its table, for its id | done |
| `LiveAction` | `LiveAction`, `"CREATE" \| "UPDATE" \| "DELETE" \| "GAP"`, read from `LiveEvent` | done |
| `LiveMessage` | `LiveEvent<A>`, with `GAP` for a restart | done |
| `AddPatch` | `AddPatch` | done |
| `RemovePatch` | `RemovePatch` | done |
| `ReplacePatch` | `ReplacePatch` | done |
| `ChangePatch` | `ChangePatch` | done |
| `CopyPatch` | `CopyPatch` | done |
| `MovePatch` | `MovePatch` | done |
| `TestPatch` | `TestPatch` | done |
| `Patch` | `Patch`, read-only | done |
| `EventPayload` | Removed: replaced by Effect's `Stream` and `PubSub` (`v3/SHAPE.md`, what 2.x code goes away) | removed |
| `EventPublisher` | Removed: replaced by Effect's `Stream` and `PubSub` (`v3/SHAPE.md`, what 2.x code goes away) | removed |
| `RpcQueryResult` | `StatementAnswer`, read from the wire by `readAnswers` | done |
| `RpcQueryResultOk` | `StatementAnswer` with `ok: true` | done |
| `RpcQueryResultErr` | `StatementAnswer` with `ok: false` and one of the server's ten tags | done |
| `RpcRequest` | `Call` of `Transport`: the method, its parameters, the session and the transaction | done |
| `RpcResponse` | Removed: an answer is the value a transport's `request` succeeds with, or a tagged failure (decision 15) | removed |
| `RpcSuccessResponse` | Removed: an answer is the value a transport's `request` succeeds with (decision 15) | removed |
| `RpcErrorResponse` | Removed: a failed answer is a tagged failure of the transport's `request` (decision 25) | removed |
| `SqlDialect` | `SqlDialect` | done |
| `SqlBatchEntry` | `SqlBatchEntry`, read-only | done |
| `SqlStatements` | `SqlStatements`, read-only | done |
| `SqlType` | `SqlType`. Its `name` is `string \| null`: a 4.0.0 server names an untyped column's type `null`, which 2.x typed as text and passed on as it came | done |
| `SqlColumn` | `SqlColumn` | done |
| `SqlCommand` | `SqlCommand` | done |
| `SqlError` | `SqlError` | done |
| `SqlStatementOk` | `SqlStatementOk`, its rows `unknown` | done |
| `SqlStatementErr` | `SqlStatementErr` | done |
| `SqlStatementResult` | `SqlStatementResult` | done |
| `SqlResult` | `SqlResult`, read by `readSqlResult`: an answer without its statements is `SurrealProtocolError` | done |
| `StandardSchemaV1` | `StandardSchema.StandardSchemaV1` from `effect`, taken by every `decoder` | done |
| `Session` | `SessionId`, sealed: made only by a transport (decision 29) | done |
| `QueryResponseKind` | `QueryChunk`'s `kind`: `rows`, `single`, `finished` or `failed` | done |
| `ConnectionStatus` | `ConnectionStatus`: `connecting`, `connected`, `reconnecting` or `closed` | done |
| `EngineFactory` | Removed: an engine is a transport layer chosen in code (decisions 15 and 34) | removed |
| `Codecs` | Removed: 2.2.2's map of codec factories. `transport.codecs` takes the codecs themselves: `cbor`, `cbor2` and `shaped` (decision 15) | removed |
| `Engines` | Removed: an engine is a transport layer chosen in code (decisions 15 and 34) | removed |
| `DataStream` | The same type, as 2.2.2 has it | done |
| `QueryType` | The type of `StatementResult.type` remains `"live"`, `"kill"` or `"other"`. Both entries report it through `queryStatements`. | done |
| `RetryValue` | Removed: a caller repeats a call with `Effect.retry`; the SDK repeats only what it made atomic (decision 37) | removed |
| `CodecRegistry` | Removed: 2.2.2's map of codec factories. `transport.codecs` takes the codecs themselves: `cbor`, `cbor2` and `shaped` (decision 15) | removed |
| `SurrealProtocol` | Removed: a transport is a layer (decision 15), and its address type says which protocol it speaks (decision 34) | removed |
| `TransferProgress` | `TransferProgress`: `loaded`, and `total` when it is known | done |
| `ProgressCallback` | `ProgressCallback`, `(progress: TransferProgress) => void`, the `progress` option of `import`, `export` and `exportModel`. One that throws does not fail the transfer and is not called again, as in 2.2.2; what it threw is logged with `Effect.logWarning`, where 2.2.2 threw it again on its own | done |
| `SurrealEngine` | Removed: a transport implements `TransportShape` (decision 15) | removed |
| `EngineEvents` | A transport's `status`, its `restores`, and `failures`, a `Stream` of each failure to connect, the `error` event, on the WebSocket transport; the client shows the last as `db.status.failure` | done |
| `CompilableQuery` | Removed: nothing is built ahead of the call (decision 9); a query is a string or a `BoundQuery` | removed |
| `InnerQuery` | Removed: nothing is built ahead of the call (decision 9); a query is a string or a `BoundQuery` | removed |
| `QueryLike` | A string or a `BoundQuery`, what `query` takes, and a `Statement` for `execute` | done |
| `ConnectionSession` | Removed: a session's state is the client's, read through `namespace`, `database`, `variables` and `accessToken`, never shown as a value that could be written (decision 35) | removed |
| `ConnectionState` | Removed: the connection's state is `status`, a `Subscribable`, and a session's state is read through the session (decision 35) | removed |
| `CredentialSource` | Removed: a session's credentials are its `Auth`, and the transport is handed its provider for a restore (decision 24) | removed |
| `DriverContext` | Removed: an engine is a transport layer, built with what its layer takes (decision 15) | removed |
| `RecordResult` | The facade's `RecordResult<T>`, as 2.x's: the answer of a call given `T`, or a table whose records have a type, which nothing checks. In the Effect API an answer is `unknown` until a decoder says what it is (decision 10) | done |
| `VersionInfo` | The same type, as 2.2.2 has it | done |
| `NamespaceDatabase` | `{ namespace?, database? }`, what `use` takes, and the session's `namespace` and `database` | done |
| `QueryStats` | `stats` of each `StatementAnswer` of `queryAnswers`, for a kept or a failed statement; the counts are `-1`, as in 2.2.2. A streamed chunk carries none | done |
| `QueryChunk` | `QueryChunk`: `rows`, `single`, `finished` or `failed`, each naming its statement | done |
| `QueryResponseSuccess` | `StatementAnswer` with `ok: true` and its `value` | done |
| `QueryResponseFailure` | `StatementAnswer` with `ok: false` and the server's `error`, one of its ten kinds | done |
| `QueryResponse` | `StatementAnswer` | done |
| `TRACE_KINDS` | `TRACE_KINDS` | done |
| `TraceKind` | `TraceKind` | done |
| `TraceRelation` | `TraceRelation`, an end absent where the session cannot read it | done |
| `TraceReference` | `TraceReference` | done |
| `TraceLink` | `TraceLink` | done |
| `QueryTrace` | `QueryTrace`, read-only, read by `readTrace`, which keeps only entries whose ids are record ids (D37) | done |
| `ChannelIterator` | Removed: replaced by Effect's `Stream` and `PubSub` (`v3/SHAPE.md`, what 2.x code goes away) | removed |
| `Features` | `ServerFeature` and `serverFeatures` | done |
| `StreamedRow` | `queryRows`'s element: one row, decoded when the call has a decoder | done |
| `Frame` | `QueryChunk` | done |
| `ValueFrame` | `QueryChunk` of `kind: "rows"` or `"single"` | done |
| `ErrorFrame` | `QueryChunk` of `kind: "failed"`, with the server's error for its statement | done |
| `DoneFrame` | `QueryChunk` of `kind: "finished"`, after a statement's `rows`. A `single` chunk ends its statement itself, where 2.2.2 gives a `DoneFrame` after both | done |
| `MINIMUM_VERSION` | Kept as 2.2.2 has it (decision 8) | done |
| `MAXIMUM_VERSION` | Kept as 2.2.2 has it (decision 8) | done |
| `ManagedLiveSubscription` | `LiveHandle`, from `live`, restarted with `restart: true` | done |
| `UnmanagedLiveSubscription` | `LiveHandle`, from `liveOf`, never restarted | done |
| `LiveDispatcher` | Removed: replaced by Effect's `Stream` and `PubSub` (`v3/SHAPE.md`, what 2.x code goes away) | removed |
| `Publisher` | Removed: replaced by Effect's `Stream` and `PubSub` (`v3/SHAPE.md`, what 2.x code goes away) | removed |
| `StatementResult` | `StatementResult`: `index`, `value`, `stats`, `type`, `single`, and `trace` when `queryStatements` was given `trace` | done |
| `StatementOf` | Removed: an answer is `unknown` until a decoder says what it is (decision 10) | removed |
| `ChunkSource` | Removed: a stream is an Effect `Stream` of `QueryChunk` (decision 9) | removed |
| `RowStream` | `queryRows`, an Effect `Stream` of rows | done |
| `StatementStream` | `queryStatements(query)`, a `Stream` under `Capability.Streaming`; the facade's is an async iterable | done |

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
| `HttpConnectionError#status`, `#buffer`, `#statusText` | `SurrealHttpError`: `status`, `statusText` when the answer gave one, and `body`, the answer as text | done |
| `UnsupportedVersionError#minimum`, `#maximum` | `SurrealUnsupportedVersionError`: the same fields | done |
| `SchemaValidationError#issues`, `#subject` | `SurrealDecodeError`: `cause` holds the issues; `statement` says which answer failed. `subject`: removed, the call whose error it is names it | removed |
| `Frame#isValue`, `#isError`, `#isDone` | `QueryChunk`'s `kind`: `"rows"` or `"single"`, `"failed"`, `"finished"` | done |
| `Publisher#subscribe`, `#subscribeFirst`, `#publish` | Removed: watch a `Subscribable`'s `changes`, a `Stream`; take its first element with `Stream.take(1)` | removed |
| `QueryStats` fields | The same five, read-only: four counts of `-1` and `duration`, a `Duration` | done |
| `QueryTrace#relations`, `#references`, `#links`, `#subscriptions`, `#partial` | `QueryTrace`, the same fields, read-only | done |
| `SurrealEvents.disconnected` | `db.status` becomes `"closed"` | done |
| The `require` condition | Removed: ESM only (decision 7). A CommonJS program loads the package with `require` of an ES module | removed |
| The `node` condition | Not needed: there is one build, and each value class of `@surrealdb/sqon` has a method under `Symbol.for("nodejs.util.inspect.custom")` that gives 2.2.2's form, coloured when `util.inspect` is asked for colours. Nothing is imported from `node:`, so a browser loads the same module | done |

## Writing a transport of your own

2.x had no transport contract to implement. A transport written for 3.0 before this change must now:

- implement `session(id)` on its `TransportShape`: a `Subscribable` of what it holds of the session, the `SessionView`, kept from the calls it carries. `Transport.sessionLedger(copy)` keeps one for a transport that restores nothing: pass each call through its `observe`, and give its `session` and `credentials`. The client keeps no copy of a session, so it is required (N03);
- implement `copy(value)` on its `TransportShape`: the value as the server would receive it, a round trip through the codec the connection writes with. The client keeps a session's variables as `copy` gives them, so it is required, and a shape without it does not compile;
- run the check a `CheckedCall`, a `begin` given `CheckedBeginOptions` and a stream given a `CheckedCall` carry, in the turn it is about to write the call, and fail with the check's `SurrealUsageError`, unsent, when it gives one. `TransportRequest`, `TransactionBegin` and `StreamRequest` are the overloads to implement; only a checked form can fail with `SurrealUsageError`;
- when it can, send the call a `Call`'s `compensate` gives for an answer that comes after the call's deadline, once. A transport that cannot leaves the late answer's work in place.

## Writing a helper over the facade

A client's type holds what its layer provided: `SurrealClient<Capability.All>` over WebSocket and `SurrealClient<Capability.Endpoints | Capability.Transfer>` over HTTP. Neither is a subtype of the other, because a call whose capability is missing is not callable. So a helper that takes any client is generic in what it was given:

```ts
const tenant = <S,>(db: PromiseSession<S>) => db.query("RETURN $tenant");
```

A program in the Effect API runs with the client's services through `db.runEffect(program)`. It may need `Surreal` and what the layer provided, and nothing else.

A session has the same `runEffect`, and its program's `Surreal` is that session, as inside the core's `Surreal.withSession(session)`. So a library whose core is Effect, with a Promise API for its own users, runs its programs on whatever client or session its user passes in, with the same `signal`, `timeout` and `requestTimeout` as any other call:

```ts
const rowsOf = <S,>(db: PromiseSession<S>, table: Table, options?: CallOptions) =>
    db.runEffect(
        Effect.flatMap(Effect.service(Surreal), (surreal) => surreal.select(table)),
        options,
    );
```

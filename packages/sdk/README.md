# surrealdb

The SurrealDB JavaScript SDK, 3.0: an Effect-native client for remote and embedded SurrealDB.

> This is 3.0, an Effect-native port of the SDK, built on a contributor's fork. It is a proposal: SurrealDB has not reviewed or released it. Coming from 2.x? Read [`MIGRATING.md`](../../MIGRATING.md): it lists every 2.x export and member with its 3.0 form, and what 3.0 does not have yet.

## Install

This fork distributes the alpha as a Git package. Install one copy of
the SDK and its peers. For the alpha.15 release, use the built package.

```sh
bun add surrealdb@github:benpsnyder/surrealdb.js#surrealdb-3.0.0-alpha.15 effect@4.1.7 typescript@7.0.2
```

For pnpm or Bun, the package.json dependency for `surrealdb` is
`"github:benpsnyder/surrealdb.js#surrealdb-3.0.0-alpha.15"`. The
`v3-effect-alpha.15` tag instead holds the entire source workspace.
Reusing a Promise `queryRows` iterable starts another query. Keep the
first result if you need to inspect it twice. For authentication
failures, `serverError` on a mapped `SurrealAuthenticationError` gives
access to the original typed refusal when present.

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

A provider given to `Auth.provider` is asked for the session's first sign-in, again after a reconnect when the session's token is no longer valid, and again `expiryMargin` before its access token expires, 60 seconds by default, so it must be safe to repeat.

`Surreal.layerHttp(url, config)` builds the client over HTTP, and `Surreal.layer(config)` builds it over any transport layer in the context. An address is typed by its scheme: a `string` from configuration goes through `isWebSocketUrl` or `isHttpUrl` first. Give the address with its `/rpc` path. What a transport cannot do, such as live queries over HTTP, is a capability in the requirements of the operation, so a program that needs it does not compile over a transport without it.

### From Effect `Config`

`Surreal.layerConfig` reads the address, the namespace, the database and a system user from Effect `Config`, and builds `layerWebSocket` or `layerHttp` by the address's scheme. Each field is a `Config` of its own, or the whole is one. The password is read with `Config.Redacted`, so it never prints, and the user signs in through a credentials provider, so a session is signed in again after a reconnect and before its token expires.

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

## Sessions

One connection carries any number of sessions, each with its own namespace, database, variables and authentication. A program that serves several databases or several principals opens one connection, and one session for each from `newSession`. `Surreal.withSession(session)` provides a session as the `Surreal` service, so code written against `Surreal` runs on the session it is given:

```ts
/** Code written against `Surreal`: it does not know which session it runs on. */
const readings = Effect.flatMap(Effect.service(Surreal), (db) => db.select(new Table("reading")));

const tenants = [
    {
        namespace: Namespace("north"),
        database: Database("readings"),
        auth: Auth.provider(Effect.succeed({ username: "reader", password: Redacted.make("…") })),
    },
    {
        namespace: Namespace("south"),
        database: Database("readings"),
        auth: Auth.provider(Effect.succeed({ username: "writer", password: Redacted.make("…") })),
    },
];

const program = Effect.scoped(
    Effect.gen(function* () {
        const db = yield* Surreal;
        const rows = [];
        for (const tenant of tenants) {
            const session = yield* db.newSession(tenant);
            rows.push(yield* readings.pipe(Surreal.withSession(session)));
        }
        return rows;
    }),
);
```

Inside `Surreal.withSession`, each call of a session goes to that session, and what only the connection has, `newSession`, `status`, `version`, `health`, `supports`, `startup` and the transfers, is the connection's. The connection is still needed, so the program still requires `Surreal`. Leaving the scope `newSession` ran in detaches the session; a server that keeps one session for each namespace, database and principal keeps each in a scope that lives as long as it is used. `newSession` needs `Capability.Sessions`, which the WebSocket layer and the embedded engines provide and HTTP does not. In the Promise facade, `session.runEffect(program)` runs a program on a session the same way.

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

Native `run` is available on a client or session. To call a function inside an interactive transaction, send a bound query such as ``tx.query(surql`RETURN fn::write(${value})`)`` on the handle. The function then participates in the transaction. The server's native function operation cannot guarantee that on the tested releases.

### Limit the body of one HTTP query

Use `HttpQueryBudget.layer` to opt in. Its service belongs to that HTTP
client. A plain HTTP client, a WebSocket client and an embedded engine
do not provide it. A bounded operation over the Promise facade uses
`runEffect` on the client that owns the service.

```ts
import { BoundQuery, HttpQueryBudget } from "surrealdb";
import { SurrealClient } from "surrealdb/promise";

const layer = HttpQueryBudget.layer("http://127.0.0.1:8000/rpc");
const db = await SurrealClient.connect(layer);
try {
    const op = HttpQueryBudget.send({
        statement: new BoundQuery("RETURN 1"),
        mode: "atomic",
        maxBytes: 4096,
    });
    console.log(await db.runEffect(op));
} finally {
    await db.close();
}
```

For the Effect API, provide that same layer to `op`. Use `"query"` for a
single ordinary query or `"atomic"` for one transaction. The latter never
splits a transaction. The limit is a positive safe integer. It includes
the encoded RPC envelope, statement and bindings. A body over the limit
fails with `SurrealEncodeError` at `request.body` before fetch. This is a
send limit. The body must first be encoded, and the limit excludes headers,
handshakes and replies. It does not cap memory or unrelated calls.

### Statement execution and transaction ownership

Inside an Effect returned by a typed statement's `bind` or `decode`, read `yield* statementTarget` to distinguish `"session"` from `"transaction"`. A transaction result is provisional until the opener commits. The observation is `"unknown"` outside the hook. Plain protocol-v1 producers keep the same arguments.

A library can use `yield* inTransactionScope` to decline a nested transaction. This reports the surrounding Effect context. A session call made there still targets the session. Neither observation grants a lease or decides whether a write committed. Pass the transaction handle explicitly to join its work and leave retries and finalization with the opener. An adapter can use `isTransactionHandle(value)` to reject a session or a copied method before dispatch. It recognizes only the original Effect handle issued by this SDK instance. A retained handle still has to pass its lease check at execution.

### Table names and compound record keys

For a table definition, use `escapeIdent` in the identifier position. For example, ``db.query(`DEFINE TABLE ${escapeIdent("entry:archive")}`)`` defines one table named `entry:archive`. Continue to bind data values. A bound `Table` is a value and the server refuses it here. A bound string works on the tested 3.x and 4.x servers, while 2.x requires the identifier.

For a compound key, keep nested records as `RecordId`, dates as `DateTime` and strings as strings. Bind the record directly, or pass it to `new StringRecordId(id)` for its text form. If you already have record text, `TextCodec.parseRecordId(text)` produces the typed record to bind. The server's string record parser on 3.x and 4.x accepts a nested record such as `entry:1foo` in an array key and refuses the nested r-string spelling `r"entry:1foo"`.

### Integral floats

Bind `new Float(2)` to send the SurrealDB float `2f`. A plain `2` still sends an integer. By default both read back as the JavaScript number `2`. To keep the distinction on HTTP or WebSocket, give the transport a preserving codec for each format it offers.

```ts
import * as Effect from "effect/Effect";
import { CborCodec, Float, Surreal } from "surrealdb";

const codecs = {
    cbor: new CborCodec({ preserveIntegralFloats: true }),
    cbor2: new CborCodec({ version: 2, preserveIntegralFloats: true }),
};
const layer = Surreal.layerHttp("http://127.0.0.1:8000/rpc", { transport: { codecs } });
const query = Effect.flatMap(Surreal, (db) =>
    db.query("RETURN $n", { bindings: { n: new Float(2) } }),
);
const program = Effect.provide(query, layer);
```

With this option, integral floats including negative zero read back as `Float`. The `surrealdb/schema` entry provides `FloatSchema` for that class and `FloatFromNumber` to construct one from a primitive. Non-integral floats remain primitive numbers, so a general numeric result may need both schemas. Read the number with `value.value` after checking `value instanceof Float`. Fractions, infinities and NaN stay primitive. `ShapedCodec` accepts the same option. The embedded engines use the default codec. Plain JSON loses the numeric kind and `JsonCodec` rejects a `Float` without a custom encoder.

### Exact CBOR strings

The SDK and SQON codecs, versions 1 and 2, preserve the exact length of
indefinite byte strings and UTF-8 text. The external `@surrealdb/cbor`
2.0.0-alpha.4 decoder, used directly, returned padded values on the two
[reported examples](https://github.com/surrealdb/surrealdb.js/issues/746).
Use the public `CborCodec` for SDK values. From the built workspace, run
`bun scripts/v3-cbor-vectors.mjs` for the application paths, or add
`--standalone` to run the exact checks on the external dependency alone.
The standalone probe fails on that version. Repeat it when the pin changes.

CBOR and shaped text preserve a leading U+FEFF, including in field names and
string record keys. Decode text as UTF-8 before comparing keys only if you
are handling raw bytes yourself.

### Integer boundaries

CBOR and shaped integers below `Number.MIN_SAFE_INTEGER` decode as `bigint`.
In particular, −2⁵³ now decodes as `-9007199254740992n`. Earlier builds could
read both that value and its predecessor as the same number. Positive 2⁵³
still decodes as a number. Keep larger keys as bigints throughout comparisons.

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

A retry requires a conflict reported for a call on this transaction in this attempt, or for its commit. A typed statement may classify it as a different error. The schedule receives the original server conflict. When the schedule stops, the caller gets the classified error. Use a distinct error for each failed operation. Reusing one object for both a conflict and an unrelated failure makes the cause ambiguous and prevents a repeat.

A decoder failure after success cannot authorize replay. If a commit was sent and its outcome is unknown, check the application state independently before deciding what to do. An error deliberately created by the body has its own policy. For example, an application that can prove its domain conflict means the atomic unit was rejected can apply a separate schedule around the transaction.

```ts
db.withTransaction((tx) => tx.execute(post, entry).pipe(Effect.mapError(toDomainError))).pipe(
    Effect.retry({ while: (error) => error._tag === "Conflict", times: 3 }),
);
```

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

Code that holds a failure as `unknown`, such as a library that wraps the client's failure in an error of its own, narrows it with `isSurrealError` and keeps its delivery:

```ts
const delivery = isSurrealError(error.cause) ? deliveryOf(error.cause) : undefined;
```

`isSurrealError` is true for an instance of a class this package exports, and false for any other value: a value that is not the client's has no delivery.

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

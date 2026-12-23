# The finished shape

What the code looks like when the port is done. `v3/DECISIONS.md` gives the reasons. `v3/TYPES.md` gives the type techniques the shapes below use.

## Packages

| Path | Package | Version | Depends on |
| --- | --- | --- | --- |
| `packages/sqon` | `@surrealdb/sqon` | next minor | `@surrealdb/cbor`, `uuidv7` |
| `packages/connection` | `@surrealdb/connection` | `0.1.0` | peer `@surrealdb/sqon` at the workspace's version: its declarations import sqon's types, and its caller passes sqon's module in |
| `packages/sdk` | `@surrealdb/effect` | `3.0.0-alpha.N` | `@surrealdb/cbor`, `uuidv7`; builds the two above into its bundle, as 2.2.2 does with sqon; peer `effect ^4.1.7` |
| `packages/surrealdb` | `surrealdb` | `3.0.0-alpha.N` | `@surrealdb/effect` and `effect`; it re-exports `@surrealdb/effect/promise` and holds no code |
| `packages/node` | `@surrealdb/node` | next major | peers `@surrealdb/effect ^3.0.0-0`, `effect`, the native package |
| `packages/wasm` | `@surrealdb/wasm` | next major | the same |
| `packages/memory` | `@surrealdb/memory` | unchanged | unchanged |
| `packages/tests` | private | | the workspace |

Each package that names TypeScript as a peer marks it optional in `peerDependenciesMeta`, so npm and pnpm, which install a required peer, do not install TypeScript into a JavaScript project.

## Directories

Before the switch (phase 3 of the goal) the 3.0 code was built in temporary directories one level down, beside the 2.x code. The switch deleted the 2.x code and moved the 3.0 code up to the directories below.

```
packages/connection/src/
  index.ts            the machine's contract: ids, phases, inputs, commands, outcomes
  call.ts             the call record, its states, the ticket of a send, the evidence of a handshake step,
                      and the only functions that make, move or end them
  machine.ts          phases, gating, generations, cancel, shutdown
  connection.ts       one connection as a synchronous whole: the machine, the wire, streams,
                      live routing and heartbeat, driven by one `step`
  frames.ts           request framing and response routing
  streams.ts          streamed query frames
  live.ts             live notification routing and staging
  heartbeat.ts        ping and pong deadlines
  server-errors.ts    the server's error read into one of its ten kinds, with that kind's details

packages/sdk/src/
  index.ts            the `@surrealdb/effect` entry
  Surreal.ts          the service, its layers and configuration, and `Surreal.withSession`, a session as the service
  Session.ts          sessions, sign-in, restore
  Query.ts            query, queryRows and the record operations
  StatementResult.ts  the statements of a streamed query, each once it is final (`queryStatements`)
  Api.ts              the custom API endpoints a database defines, typed by their paths (`api`)
  RequestTimeout.ts   `Surreal.withRequestTimeout`, a limit for the calls it is piped to
  QueryList.ts        the list form of `query`: several queries in one request, as a batch
  Transfer.ts         `import` and `export` under `Capability.Transfer`, `exportModel` under `Capability.Endpoints`
  Prefixes.ts         the string prefixes `s`, `d`, `r` and `u` (D36)
  Clauses.ts          the clauses of the record operations, as fields of their options (decision 9)
  Expr.ts             expressions: conditions written as values, as 2.2.2's `expr`
  Sql.ts              PostgreSQL and MySQL text, by the server's `pgsql` and `mysql` methods
  Trace.ts            what a query reports of the graph its statements walked, when asked
  Helpers.ts          2.2.2's helper types: `Version`, `Nullable`, `DataStream`, `FetchOptions`
  MergeBindings.ts    `mergeBindings`, which gives the merged bindings and changes neither
  QueryParams.ts      `queryParams`, the parameters of a `query` or `gql` call
  Transaction.ts      both transaction shapes
  Live.ts             live queries
  LiveActions.ts      `LIVE_ACTIONS` and `LiveAction`, the one place the actions are named
  errors.ts           every tagged error, the unions and the delivery table
  Brand.ts            the branded names and tokens, and the sealed ids
  Url.ts              the address type of each transport
  Capability.ts       what a transport can do, as services
  Statement.ts        the typed statement and `execute`'s type (decision 11)
  decoder.ts          Standard Schema decoding, and Effect Schema decoding through a lazy import
  BoundQuery.ts       `BoundQuery` and `surql`, immutable values, and what an operation sends
  telemetry.ts        the span of every public operation
  Route.ts            where a call goes, and what is checked before it is sent
  answers.ts          the one reader of a `query` call's answer, a result or failure per statement
  statements.ts       each statement's leading keyword; a batch's own `BEGIN`, `COMMIT` or `CANCEL` refused
  body.ts             an operation's body checked against its declared channels (`Exactly`)
  cleanup.ts          the `cancel` and `KILL` after a step that could not be interrupted
  parts.ts            the transactions and live queries a session builds on its own route
  transport/
    Transport.ts      the transport contract
    WebSocket.ts      socket adapter, machine driver, supervisor, reconnect
    Http.ts           one fetch per call
  internal/           helpers that are not exported
  schema/index.ts     the `@surrealdb/effect/schema` entry: brands.ts, none.ts and values.ts
  promise/index.ts    the `@surrealdb/effect/promise` entry, which `surrealdb` re-exports
    client.ts         `SurrealClient`, the core's client run by one `ManagedRuntime`
    run.ts            how a call runs and settles its Promise from its exit
    iterate.ts        a stream of the client as an async iterable
    types.ts          the facade's public types
    api.ts            the custom API endpoints in the facade
  testing/index.ts    the `@surrealdb/effect/testing` entry: a scripted transport and fault injection
    TestTransport.ts  the scripted transport, `TestTransport`, with no network

packages/surrealdb/src/
  index.ts            the `surrealdb` entry: `export * from "@surrealdb/effect/promise"`

packages/node/src-ts/, packages/wasm/src-ts/     the engine transport layers
packages/tests/surrealdb/
  typecheck/<lane>/   the type tests of each lane's contract, checked against source and build
  unit/<lane>/        each lane's tests that need no server
  typecheck/target/   the examples of the public API and the mistakes that must not compile
  fault/  integration/  conformance/
```

`@surrealdb/effect` has four entries: `.`, `./schema`, `./promise` and `./testing`. Before the switch the 3.0 client had temporary exports of its own beside the 2.x entry, and each carried its own copy of the sqon classes; the switch removed them, and the core re-exports the sqon value types, so one copy is left.

The core entry is built alone. Every other entry imports the core by the package's own name, `@surrealdb/effect`, never by a relative path. The build keeps that import as an import in the code and in the declarations, so each class, service key and sealed key exists once. An entry also does not import `@surrealdb/sqon` or `@surrealdb/connection`: both are built into the core, and the entry takes what it needs of them from the core. `bun run v3:imports` checks the source, including imports of types, and the build refuses a bundle that holds a module from outside the entry's own directory.

## Entry points

| Import | Holds |
| --- | --- |
| `@surrealdb/effect` | `Surreal`, `SurrealTransport`, `WebSocketTransport`, `HttpTransport`, `Capability`, `Auth`, the brands with their constructors (`Namespace`, `Database`, `AccessName`, `AccessToken`, `RefreshToken`, `LiveQueryId`), the sealed ids as types (`SessionId`, `TransactionId`), `WebSocketUrl`, `HttpUrl` and their guards, the errors and their unions, `delivery`, `deliveryOf`, `isSurrealError` with `AnySurrealError`, `isTransactionConflict`, `timeoutOf`, `surql`, `BoundQuery`, `Statement` with `statement`, `ok` and `err`, `Transport` with `connection` and the shapes of each capability, the types `Queryable`, `Transaction`, `TransactionHandle`, `TransactionOptions`, `ConnectionId`, `Subscribable`, `StatusView` and `RenewalFailure`; `expr` and the expression types, `LIVE_ACTIONS`, `mergeBindings` and `queryParams`, the prefixes `s`, `d`, `r` and `u`, the helper types `Version`, `VersionInfo`, `Nullable`, `DataStream` and `FetchOptions`, `serverFeatures`, and the types of the clauses, the custom API, the SQL dialects, the trace and the transfers; and the value types re-exported from `@surrealdb/sqon` |
| `@surrealdb/effect/schema` | Effect Schema codecs for the SurrealDB value types, and `NoneAsAbsent` |
| `@surrealdb/effect/promise`, and `surrealdb`, which re-exports it | `SurrealClient` and its types, `Secret` with `reveal`, `AccessToken` and `RefreshToken`, the errors, the values of the data model, `surql` and the expression helpers |
| `@surrealdb/effect/testing` | `TestTransport` and the fault-injection controls |
| `@surrealdb/node`, `@surrealdb/wasm` | `NodeEngine.layer`, `WasmEngine.layerLocal`, `WasmEngine.layerWorker` |

The examples in `packages/tests/surrealdb/typecheck/target` use these names against the built package. Importing `@surrealdb/effect` must not load any of Effect's schema modules; that is what the `./schema` entry is for. So the client imports each Effect module by its own path, never the `effect` barrel, and imports `effect/Brand` and `effect/Schema` as types only. One import is exempt: `decoder.ts` loads `effect/SchemaParser` by a dynamic import when it is first given an Effect Schema, which cannot decode without it (decision 10). `bun run v3:imports` checks all of this.

## The machine's contract

Settled for the life of a call, the send boundary, the handshake's evidence and the owner of every value, and implemented in `packages/connection/src`. Request framing, streamed query frames, live notifications and the heartbeat are implemented beside it, in their own modules, each taking the ids of one machine, and `connection.ts` drives them all with one `step`: a `frame` input of the bytes read, a `tick` input and a `wake-at` command for the one time the driver must wake at, and requests the machine frames itself, so the driver sends bytes and reads bytes. A ping and a `query_cancel` are the machine's own calls, bound to their socket; the heartbeat ends a socket with `pong-timeout` or `ping-failed`.

```ts
export type Phase = "connecting" | "handshaking" | "ready" | "closed";
export type OpenPhase = "handshaking" | "ready";
export type Origin = "user" | "internal";
export type HandshakeStep = "version" | "authenticate" | "restore";
export type ClosedReason = "closed" | "reconnect-exhausted";

/** A machine exists only inside `use`, which alone can name its owner (decision 31). */
export const withMachine: <A>(use: <Owner>(machine: ConnectionMachine<Owner>) => A) => A;

/**
 * The whole connection: the machine of one WebSocket connection, which frames every write, reads
 * every frame, routes streams and live notifications, and keeps the heartbeat, all in its one
 * `step` (decisions 16 and 17). Its owner is named only inside `use`, as with `withMachine`. The
 * WebSocket transport still drives `withMachine` and does the rest beside it; it moves onto
 * `withConnection`, and then whether `withMachine` stays public is decided.
 */
export const withConnection: <A>(
    options: ConnectionOptions,
    use: <Owner>(connection: Connection<Owner>) => A,
) => A;

export type CallId<Owner> = Sealed<number, "surrealdb/CallId"> & Owned<Owner>;
export type Generation<Owner> = Sealed<number, "surrealdb/Generation"> & Owned<Owner>;

export interface ConnectionMachine<Owner> {
    readonly state: MachineState<Owner>;
    register(origin: "user", request: Request): Registration<Owner, "user">;
    /** A call of the handshake names its socket and its step. It never moves to another socket. */
    register(origin: "internal", request: Request, generation: Generation<Owner>, step: HandshakeStep): Registration<Owner, "internal">;
    cancel(id: CallId<Owner>): Cancellation<Owner>;
    /** The ticket of the call due next on the open socket, the same until it is used. */
    next(): Ticket<Owner> | undefined;
    step(input: Input<Owner>): Step<Owner>;
}

export interface InputByPhase<Owner> {
    readonly connecting: SocketOpened | Shutdown;
    readonly handshaking: SendAttempted<Owner> | HandshakeDone<Owner> | ReplyReceived<Owner> | SocketClosed<Owner> | Shutdown;
    readonly ready: SendAttempted<Owner> | ReplyReceived<Owner> | SocketClosed<Owner> | Shutdown;
    readonly closed: never;
}

/** The only input that makes a call written: one ticket, one attempt of `socket.send`. */
export interface SendAttempted<Owner> { readonly kind: "send-attempted"; readonly ticket: Ticket<Owner>; readonly threw: boolean }

/** The handshake ends on the machine's evidence, given back by the driver once it checked each answer. */
export interface HandshakeDone<Owner> {
    readonly kind: "handshake-done";
    readonly generation: Generation<Owner>;
    readonly version: Passed<Owner, "version">;
    readonly authentication: Passed<Owner, "authenticate"> | "unauthenticated";
    readonly restored: ReadonlyArray<Passed<Owner, "restore">>;
}

export type Command<Owner> = SettleCommand<Owner> | CloseSocketCommand<Owner>;
export type Ignored = "phase" | "generation" | "unanswered" | "unknown-call" | "ticket" | "evidence";

export type Outcome =
    | { readonly kind: "result"; readonly sent: true; readonly value: unknown }
    | { readonly kind: "server-error"; readonly sent: true; readonly error: unknown }
    | { readonly kind: "terminated"; readonly sent: true; readonly reason: "disconnected" | "closed" }
    | { readonly kind: "unavailable"; readonly sent: false; readonly reason: ClosedReason | "disconnected" };
```

`CallId` and `Generation` are sealed numbers that only the machine makes, and carry its owner. A ticket, a settle command and a `Passed` are instances of private classes in `call.ts`, which also hold the owner at run time; `offer` makes a ticket from a waiting call and a gate, and `attempt` makes a written call from a ticket and the call it names, and nothing else does (decision 31). `unavailable` with `disconnected` is only for a call of the handshake whose socket ended before its turn: a user call waits for the next socket.

The driver runs one synchronous section (decision 18): it applies a step's commands, then drains `next()`: for each ticket it hands the frame to `socket.send` once and reports `send-attempted`, with `threw` when `send` threw. A `send` that threw ends the socket in that step, with a `close-socket` command of reason `send-failed`. Every command of a step is appended one at a time, so a shutdown with any number of calls settles each. An outcome, its evidence and its command are frozen.

The types of the inputs make the machine handle every input of every phase: a phase's `switch` does not compile if it leaves out an input that phase accepts. They do not stop a driver from sending an input in the wrong phase, because the machine's phase changes as it runs. Such an input, one that names an older socket, a ticket that is not the one offered last, and evidence that is not fresh are ignored and the step says why. That is tested (`v3/TYPES.md`, "What types do not prove").

Still to come, as the `machine` lane lands them: a `frame` input and an encoded frame on the ticket, a `tick` input with `wake-at` and the other reasons for `close-socket`, `stream-frame` and `live` commands.

## The transport's contract

Settled in `packages/sdk/src/transport/Transport.ts`. A transport offers:

- `connection`: the `ConnectionId` of its connection, an instance of a private class made by `Transport.connection()`, which takes nothing and so makes a new identity and never an existing one.
- `request(call)`, of type `TransportRequest`: one `Call`, an RPC method with its parameters, session and transaction, answered with `unknown` or failing with `TransportFailure | ServerFailure`. A `Call` may carry its own `timeout`, and an optional `compensate`: a pure function from a late answer to the one call that undoes it, sent once when the answer comes after the deadline. A `CheckedCall` carries a `recheck` as well, which the transport runs in the turn it is about to write the call; the call fails with the check's `SurrealUsageError`, unsent, when it gives one. A plain `Call` cannot fail with `SurrealUsageError`, which the client gives before a call reaches its transport.
- `copy(value)`: required. The value as the server would receive it now, a round trip through the codec the connection writes with. A session keeps its variables as `copy` gives them. It throws the codec's error for a value the codec cannot carry.
- `supports(feature)`: what this server's version allows. The `feature` is one of the fixed list of version-gated features.
- `session(id)`: required. What the transport holds of a session, a `SessionView`, as a `Subscribable` to read and to watch, or `undefined` for a session it never attached or has detached. The client reads a session's state from it (N03, ruling 4).
- `status`: the connection's state, as a `Subscribable`.
- Optionally `ready`, `health`, `credentials` and `restores`: the stream of `Restored`, one report for each session restored after a reconnect, with how it was authenticated, the `refusals` of each way that did not work, the restore calls the server refused as `DroppedRestore` in `dropped`, and the tokens a restore gave it. Also optional, `failures`: the stream of each failure of an attempt to make the socket ready, as it happens, the last replayed to a late reader, 2.2.2's `error` event; the WebSocket transport has it, HTTP and the engines leave it out.

The client shows these reports on `Connection.status`, a `StatusView`: the connection's state as a `Subscribable`, `restored`, a read-only `Subscribable` of the last report of each session, latest first, `failure`, a read-only `Subscribable` of the last failure to connect, `undefined` until one failed, and `renewal`, a read-only `Subscribable` of the last renewal before expiry that failed, a `RenewalFailure` with its session and cause, `undefined` until one failed (ruling 4). `typecheck/transport/restored.ts` holds each of the three types with equality, and the view to those members and no other (`viewKeys`).

What only some transports can do is not on this contract. Each is a capability, a service of its own that the transport's layer provides beside the transport, whose value holds the granting transport's `ConnectionId`:

| Capability | Operations | WebSocket | HTTP | Embedded engines |
| --- | --- | --- | --- | --- |
| `Capability.Live` | `notifications(id)`: the stream of a live query, failing with `SurrealLiveClosedError` after every buffered notification | yes | no | yes |
| `Capability.Sessions` | `attach`, optional `attachWithTimeout(limit)`, `detach(session)` | yes | no | yes |
| `Capability.Transactions` | `begin(session, options?)`, a `TransactionBegin`, which can fail with `SurrealUnsupportedFeatureError`; `commit` and `cancel`. `BeginOptions` gives a `begin` its own `timeout`; `CheckedBeginOptions` adds a `recheck`, and only that form can fail with `SurrealUsageError` | yes | no | yes |
| `Capability.Streaming` | `stream(call)`, a `StreamRequest`: one call, many frames, pulled by the reader where the transport can be pulled. A `CheckedCall` is checked as `request` checks it, and only it can fail with `SurrealUsageError` | yes | no | yes |
| `Capability.Endpoints` | `request(request)`: one request to an HTTP endpoint of the server beside `/rpc`, such as `/import`, `/export` and `/ml/export`, with the session's namespace, database and token. It fails with `SurrealConnectionUnavailableError`, `SurrealEndpointTerminatedError` or `SurrealTimeoutError` | yes | yes | no |
| `Capability.Transfer` | `via`: how the transport carries an import and an export of SurrealQL, which need it in place of `Capability.Endpoints`; a model export still needs `Capability.Endpoints`. An embedded engine carries them through its own import and export functions | yes | yes | yes |

The layer types are `WebSocketTransportLayer` (every capability, no error, no requirement), `HttpTransportLayer` (none of the four capabilities of a connection, and `Capability.Endpoints` and `Capability.Transfer`) and `EngineTransportLayer` (the engine's capabilities named one by one, and `SurrealConnectError`). `typecheck/transport/transport.ts` asserts each channel of each with equality. A transport lane checks its implementation against these with `Transport.Channels` before it widens it to the published signature.

These six are the capabilities settled so far. `Capability.All` names them together. The parity inventory adds one for each further operation that some transport lacks. At 2.2.2 those are refresh tokens and model export, which WebSocket and HTTP have and the embedded engines lack. An engine's layer therefore names its capabilities one by one and never uses `Capability.All`.

An operation that uses a capability compares its `ConnectionId` with its client's transport's, by reference, before anything is sent, and fails with `SurrealUsageError` of reason `other-connection` otherwise (decision 30).

## The typed statement

Settled in `packages/sdk/src/Statement.ts` (decision 11, `v3/TYPES.md` technique 15). `Queryable<R>.execute(statement, ...args)` runs a `Statement`, a plain value with `"~surrealdb/statement": 1`, `text`, and the hooks `bind`, `decode` and `classify`. `ok`, `err` and `statement` are the values that go with it. A producer with no Effect dependency writes one with a type-only import.

## Errors

| Tag | When | Did the request reach the server | `delivery` |
| --- | --- | --- | --- |
| `SurrealConnectError` | Dial or protocol negotiation failed | No | `never-sent` |
| `SurrealUnsupportedVersionError` | The server's version is out of range | Only the version check | `never-sent` |
| `SurrealConnectionUnavailableError` | Closed, or reconnecting gave up, before the call was written | No | `never-sent` |
| `SurrealUnsupportedFeatureError` | This server's version cannot do this | No | `never-sent` |
| `SurrealUsageError` | Includes a call on an ended transaction, on a closed session and on another connection's handle | No | `never-sent` |
| `SurrealEncodeError` | A value failed the strict wire check or a request decoder, or an input was refused before it was sent: a model's name or version that is not one path segment, a header `fetch` would refuse, a sign-in that names a database without its namespace, or, from an untyped caller, a query that is neither text nor a `BoundQuery`, `run` arguments that are not a list, or an `authenticate` token that is not one | No | `never-sent` |
| `SurrealExpressionError` | An expression could not be written: `expr` was given one that says it cannot be, or that threw | No | `never-sent` |
| `SurrealAuthResolverError` | The application's credentials provider failed | No | `never-sent` |
| `SurrealTimeoutError` | The request timeout passed | Its `sent` field says | `by-sent-field` |
| `SurrealCallTerminatedError` | The call was written and its connection then ended | Yes. Outcome unknown | `outcome-unknown` |
| `SurrealEndpointTerminatedError` | A request to an HTTP endpoint beside `/rpc` was sent and then failed below HTTP, or its transport closed | Yes. Outcome unknown | `outcome-unknown` |
| `SurrealTransactionOutcomeUnknownError` | A commit was written and not acknowledged | Yes. Read back first | `outcome-unknown` |
| `SurrealProtocolError` | The client could not read the server's frame | Yes. Outcome unknown | `outcome-unknown` |
| `SurrealHttpError` | An HTTP failure outside the RPC envelope. `retryAfter`, when present, is the wait the server's `Retry-After` header named; the call is not sent again for it | Yes. Outcome unknown | `outcome-unknown` |
| `SurrealUnsuccessfulApiError` | A custom API endpoint answered with a status outside 200 to 299 a call that asked for its body alone (`value: true`). It carries the whole response | Yes. The endpoint ran | `answered` |
| `SurrealImportError` | An import ran and some of its statements did not apply; it holds their errors, up to the first hundred, and how many failed. Every statement not reported was applied | Yes | `answered` |
| `SurrealAuthenticationError` | The server rejected a sign-in, sign-up or token | Yes | `answered` |
| `SurrealDecodeError` | The answer did not fit the decoder | Yes. The statement ran | `answered` |
| `SurrealLiveClosedError` | A live query ended: `killed`, `disconnected`, `overflow`, `restart-failed` | Yes | `answered` |
| `SurrealValidationError`, `SurrealConfigurationError`, `SurrealThrownError`, `SurrealQueryError`, `SurrealSerializationError`, `SurrealNotAllowedError`, `SurrealNotFoundError`, `SurrealAlreadyExistsError`, `SurrealServerConnectionError`, `SurrealServerInternalError` | The server's ten error kinds | Yes. In a query of several statements, earlier ones may have been applied | `answered` |

The last column is the `delivery` table in `errors.ts`. The compiler rejects the table unless it has one entry for every tag. `deliveryOf(error)` returns `never-sent`, `outcome-unknown` or `answered`, and decides a timeout by its `sent` field. A call that was never sent is always safe to send again.

`deliveryOf` takes one of the client's errors and nothing else. Code that holds a failure as `unknown`, as a library does that wraps the client's failure in an error of its own, narrows it with `isSurrealError(value)` and then asks: `isSurrealError(cause) ? deliveryOf(cause) : undefined`. The guard is true for an instance of a class the entry exports and false for a look-alike object with a `_tag`, and `@surrealdb/effect/promise`, which `surrealdb` re-exports, has the same function. A value that is not the client's has no delivery (decision 32).

`StartupFailure` is what building the client's layer can fail with. It is `SurrealConnectError`, `SurrealUnsupportedVersionError`, `SurrealAuthenticationError` or `SurrealAuthResolverError`. A failure after the socket has opened, such as selecting the namespace or setting a variable, is a `SurrealConnectError` whose `cause` is the call's failure: the server was reached, and the client did not connect (`Surreal.ts`, `startupOf`). `typecheck/client/errors.ts` holds the union with equality (`startup`).

No error says that a transport cannot do something. That is a capability the transport's layer does not provide, and the call does not compile (decision 30).

A transaction conflict is a `SurrealQueryError` whose detail kind is `TransactionConflict`. Any statement can raise one. `isTransactionConflict` classifies it and says nothing of what was applied. The SDK repeats a conflict only for a unit it made atomic, with the `retryConflicts` option of `transaction([...])` and of `withTransaction` (decision 37). In `withTransaction`, the conflict of a call on the handle repeats the body whatever error that call failed with, as when a statement's `classify` gave the conflict another error: the schedule is given the conflict, and the caller the call's own failure. `query` has no such option: in a query of several statements that are not one transaction, the statements before the failing one may have been applied, and trying it again applies them twice. The database undoes only its own writes: whatever else a body of `withTransaction` does is done again when it is tried again.

Every field that names a member of a known set has that set's type. The server's details are the unions of 2.2.2, one for each kind that 2.2.2 types, and the reader of a frame gives `undefined` for a detail it does not know. A thrown error and an internal one carry the open shape every detail has on the wire, and `SurrealServerInternalError.kind` is the kind as the server sent it. The reasons of `SurrealUsageError` and `SurrealProtocolError` are `usageReasons` and `protocolReasons`, and the method of a terminated call is one of `rpcMethods`. The `delivery` table is frozen. `rpcMethods` are the methods as 2.2.2 sends them; `LIVE SELECT` and `KILL` are sent as `query`. 2.2.2 also chains a server error to the inner error that caused it (`ServerError.cause`); each server tag keeps that chain as `cause`, a read-only `ServerErrorCause` (`ServerFields.cause`), which the reader of a frame reads to at most 32 causes.

## What 2.x code goes away

Deleted at the switch, with nothing ported line for line. These were 2.x paths:

- `sdk/src/internal/dispatched-promise.ts` and every builder that extends it
- `sdk/src/internal/abort.ts`, `reconnect.ts`, `retry.ts`, `backoff.ts`
- `sdk/src/utils/publisher.ts`, `channel-iterator.ts`, `live-dispatcher.ts`
- `sdk/src/controller/` and `sdk/src/engine/`
- the CommonJS builds

Kept and moved: protocol negotiation order, the shaped-codec scopes, feature gates, version checks, error parsing, and the import, export and custom API endpoints.

## Installing from the branch

A consumer using pnpm pins a commit:

```yaml
# pnpm-workspace.yaml
overrides:
  '@surrealdb/effect': 'github:surrealdb/surrealdb.js#<commit>&path:/packages/sdk'
allowBuilds:
  '@surrealdb/effect@https://codeload.github.com/surrealdb/surrealdb.js/tar.gz/<commit>#path:/packages/sdk': true
```

`effect` is the consumer's own dependency. `surrealdb` names `@surrealdb/effect` as `workspace:^`, which only a publish resolves, so it cannot be installed from git; a Promise program installs `@surrealdb/effect` and imports `@surrealdb/effect/promise`. A consumer that imports `@surrealdb/sqon`, `@surrealdb/node` or `@surrealdb/wasm` directly adds each the same way.

pnpm prepares a git dependency by installing it and running its `prepare` script. It finds `bun.lock` and runs `bun install` in the package's directory, with the repository around it, so `bun run v3:link` was measured with Bun on the path. A consumer that installs from git with Bun itself sets `SURREALDB_PREPARE=1`: the script cannot tell that install from Bun's install of this workspace, where it builds nothing. `scripts/prepare.ts` builds every published package whose `dist` is missing, once, and does nothing in Bun's own install of the workspace, where `bun run build` is a step of its own. `@surrealdb/effect` has no dependency on another package of the workspace: sqon and the connection are built in, so they are development dependencies, and pnpm's default `blockExoticSubdeps` has nothing to block.

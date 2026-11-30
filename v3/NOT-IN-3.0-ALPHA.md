# Not in 3.0.0-alpha

**272 rows of `v3/PARITY.md` marked `done` cite no test.** That is the count of `done` rows whose 3.0 cell names no test file, type test or server suite, after the remediation wave's merges; an earlier count by another reading gave 269. Each such row rests on the code it names and on the gates, not on a test of its own.

What the first alpha of 3.0 does not have, written at the switch from `v3/PARITY.md`. Each entry is a row still marked `todo` there, with its one-line reason; the row itself holds the full text. The second part lists every 2.x test file whose port is missing or partial.

## Exports of `surrealdb` (28)

- `RpcErrorCause` (client): not built: `readServerError` keeps `code`, `message`, `kind` and `details` and drops the wire's `cause` (`packages/sdk/src/internal/server-error.ts`), which 2.2.2 parses into a chain on `ServerError.cause` (`internal/parse-error....
- `ApiRequest` (client): not settled by its lane
- `PathDef` (client): not settled by its lane
- `DefaultPaths` (client): not settled by its lane
- `SurrealApi` (client): not settled by its lane
- `ExportPromise` (client): not settled by its lane
- `ExportModelPromise` (client): not settled by its lane
- `ImportPromise` (client): not settled by its lane
- `SessionEvents` (client): a session's state is read on demand (`namespace`, `database`, `variables`, `accessToken`);
- `SurrealEvents` (client): the connection's state is `status`, a `Subscribable` to read and watch.
- `UnsuccessfulApiError` (client): not settled by its lane
- `ImportError` (client): not settled by its lane
- `AccessSystemAuth` (client): not settled by its lane
- `AccessBearerAuth` (client): not settled by its lane
- `AccessAuth` (client): not settled by its lane
- `ProvidedAuth` (client): `Credentials`, which the provider's `Effect` gives.
- `TransferProgress` (client): not settled by its lane
- `ProgressCallback` (client): not settled by its lane
- `EngineEvents` (client): a transport's state is `status`, and its restores `restores`.
- `SqlExportOptions` (client): not settled by its lane
- `MlExportOptions` (client): not settled by its lane
- `QueryStats` (client): the server's time for each statement has no 3.0 form: `StatementAnswer` (`packages/sdk/src/answers.ts`) and `QueryChunk` carry none, and a span times the call from the client.
- `StatementResult` (client): no operation gives a statement whole once it is final.
- `StatementStream` (client): no operation gives a statement whole once it is final.
- `s` (client): interpolated text is a template literal;
- `d` (client): a `DateTime` is made with its constructor, re-exported;
- `r` (client): a `StringRecordId` is made with its constructor, re-exported;
- `u` (client): a `Uuid` is made with its constructor, re-exported;

## Methods and properties (55)

- `Surreal#subscribe` (client): `status.changes`, a `Stream` of the connection's state.
- `Surreal#connect` (client): building the layer: `Surreal.layerWebSocket(url, config)`, `Surreal.layerHttp(url, config)`, or `Surreal.layer(config)` over a transport;
- `Surreal#import` (client): not built: the 3.0 conformance scenarios `import-reports-failed-statements`, `import-needs-option-import` and `deny-http-route-import` fail on it
- `Surreal#export` (client): not built
- `Surreal#exportModel` (client): not settled by its lane
- `SurrealSession#subscribe` (client): a session's state is read on demand (`namespace`, `database`, `variables`, `accessToken`);
- `SurrealSession#accessToken` (client): `accessToken`, an `Effect` of the `AccessToken` the client last saw, `Redacted`.
- `SurrealSession#authenticate`, the `Tokens` form (client): not built; `authenticate` takes an `AccessToken` only, and 2.2.2's exchange of a refresh token has no 3.0 form.
- `SurrealQueryable#api` (client): not settled by its lane
- `SurrealQueryable#run`, the versioned form (client): not built; `run(name, args, options)` calls a function with no version.
- `SurrealQueryable#query` (client): `query(text, { bindings, decoder })`, the text a string or a `BoundQuery`, and `execute(statement, ...args)` for a typed statement.
- `SurrealQueryable#relate` (client): `relate(from, edge, to, { content, decoder })`.
- `SurrealRequestScope#import` (client): not settled by its lane
- `SurrealRequestScope#export` (client): not settled by its lane
- `SurrealRequestScope#exportModel` (client): not settled by its lane
- `SurrealApi#header` (client): not settled by its lane
- `SurrealApi#invoke` (client): not settled by its lane
- `SurrealApi#get` (client): not settled by its lane
- `SurrealApi#post` (client): not settled by its lane
- `SurrealApi#put` (client): not settled by its lane
- `SurrealApi#delete` (client): not settled by its lane
- `SurrealApi#patch` (client): not settled by its lane
- `SurrealApi#trace` (client): not settled by its lane
- `ExportPromise#raw` (client): not settled by its lane
- `ExportPromise#signal` (client): not settled by its lane
- `ExportPromise#requestTimeout` (client): not settled by its lane
- `ExportPromise#progress` (client): not settled by its lane
- `ExportModelPromise#raw` (client): not settled by its lane
- `ExportModelPromise#signal` (client): not settled by its lane
- `ExportModelPromise#requestTimeout` (client): not settled by its lane
- `ExportModelPromise#progress` (client): not settled by its lane
- `ImportPromise#signal` (client): not settled by its lane
- `ImportPromise#requestTimeout` (client): not settled by its lane
- `ImportPromise#progress` (client): not settled by its lane
- `ApiPromise#json` (client): not settled by its lane
- `ApiPromise#header` (client): not settled by its lane
- `ApiPromise#query` (client): not settled by its lane
- `ApiPromise#value` (client): not settled by its lane
- `ApiPromise#signal` (client): not settled by its lane
- `ApiPromise#requestTimeout` (client): not settled by its lane
- `ApiPromise#request` (client): not settled by its lane
- `ApiPromise#response` (client): not settled by its lane
- `ApiPromise#compile` (client): not settled by its lane
- `ApiPromise#stream` (client): not settled by its lane
- `AuthPromise#requestTimeout` (client): Ruling 2 of the second review: `Surreal.withRequestTimeout`, not built
- `CreatePromise#requestTimeout` (client): Ruling 2 of the second review: `Surreal.withRequestTimeout`, not built
- `DeletePromise#requestTimeout` (client): Ruling 2 of the second review: `Surreal.withRequestTimeout`, not built
- `InsertPromise#requestTimeout` (client): Ruling 2 of the second review: `Surreal.withRequestTimeout`, not built
- `Query#requestTimeout` (client): Ruling 2 of the second review: `Surreal.withRequestTimeout`, not built
- `Query#statements` (client): no operation gives a statement whole once it is final.
- `RelatePromise#requestTimeout` (client): Ruling 2 of the second review: `Surreal.withRequestTimeout`, not built
- `RunPromise#requestTimeout` (client): Ruling 2 of the second review: `Surreal.withRequestTimeout`, not built
- `SelectPromise#requestTimeout` (client): Ruling 2 of the second review: `Surreal.withRequestTimeout`, not built
- `UpdatePromise#requestTimeout` (client): Ruling 2 of the second review: `Surreal.withRequestTimeout`, not built
- `UpsertPromise#requestTimeout` (client): Ruling 2 of the second review: `Surreal.withRequestTimeout`, not built

## Configuration options (22)

- `ServerErrorOptions.cause` (client): not built: `readServerError` keeps `code`, `message`, `kind` and `details` and drops the wire's `cause` (`packages/sdk/src/internal/server-error.ts`), which 2.2.2 parses into a chain on `ServerError.cause` (`internal/parse-error....
- `RequestOptions.uploadProgress` (client): not settled by its lane
- `CredentialedRequestOptions.uploadProgress` (client): not settled by its lane
- `ConnectOptions.invalidateOnExpiry` (client): not settled by its lane
- `ConnectOptions.expiryMargin` (client): not settled by its lane
- `TransactionOptions.as` (client): not built: a call carries no credentials of its own (`Call`).
- `SqlExportOptions.users` (client): not settled by its lane
- `SqlExportOptions.accesses` (client): not settled by its lane
- `SqlExportOptions.params` (client): not settled by its lane
- `SqlExportOptions.functions` (client): not settled by its lane
- `SqlExportOptions.analyzers` (client): not settled by its lane
- `SqlExportOptions.apis` (client): not settled by its lane
- `SqlExportOptions.buckets` (client): not settled by its lane
- `SqlExportOptions.modules` (client): not settled by its lane
- `SqlExportOptions.configs` (client): not settled by its lane
- `SqlExportOptions.tables` (client): not settled by its lane
- `SqlExportOptions.versions` (client): not settled by its lane
- `SqlExportOptions.records` (client): not settled by its lane
- `SqlExportOptions.sequences` (client): not settled by its lane
- `SqlExportOptions.v3` (client): not settled by its lane
- `MlExportOptions.name` (client): not settled by its lane
- `MlExportOptions.version` (client): not settled by its lane

## Members of other classes and types (4)

- `HttpConnectionError` (transport): `statusText` is not built; `SurrealHttpError` has `status` and `body`.
- `SchemaValidationError` (client): `subject` is not built; `SurrealDecodeError` names the `statement` instead.
- `QueryStats` (client): `recordsReceived`, `bytesReceived`, `recordsScanned`, `bytesScanned` and `duration` are not built.
- `package.json#exports` (client): the `node` condition, the server build that rendered values for `util.inspect`, is not built; `require` is removed by decision 7.

## Test files (48)

- `packages/tests/surrealdb/integration/abort-import-export-credentials.test.ts` (tests): not ported yet: import and export are not built, nor credentials for each request;
- `packages/tests/surrealdb/integration/abort-import-export.test.ts` (tests): not ported yet: import and export are not built;
- `packages/tests/surrealdb/integration/abort-live-credentials.test.ts` (tests): not ported: it tests the credentials resolved for each request, which is `todo` with the rows of `as`.
- `packages/tests/surrealdb/integration/authentication.test.ts` (tests): ported to `packages/tests/surrealdb/integration/ported/authentication.test.ts`, over WebSocket and HTTP: a root sign-in gives a `Redacted` access token, invalid credentials fail with `SurrealAuthenticationError`, a record ...
- `packages/tests/surrealdb/integration/codec/cbor.test.ts` (tests): not ported yet.
- `packages/tests/surrealdb/integration/codec/cbor2.test.ts` (tests): not ported yet: it needs a server that speaks `cbor.2`, from 4.0, which the local and CI servers of the 3.0 tests are not, and the client's choice of format (`DriverOptions.codecs`, `client`)
- `packages/tests/surrealdb/integration/codec/types40.test.ts` (tests): not ported yet: it needs a SurrealDB 4.0 server, which the local and CI servers of the 3.0 tests are not
- `packages/tests/surrealdb/integration/connection.test.ts` (tests): ported to `packages/tests/surrealdb/integration/ported/connection.test.ts`, on every target: `version` begins `surrealdb-`, `health` answers, `version` and `invalidate` need no namespace, `use` selects a namespace and a da...
- `packages/tests/surrealdb/integration/dynamic-authentication.test.ts` (tests): not ported yet: it tests credentials resolved for each call and on a schedule, which 3.0 does not have (its provider is asked after a reconnect and before a token expires);
- `packages/tests/surrealdb/integration/export.test.ts` (tests): not ported yet: export is not built;
- `packages/tests/surrealdb/integration/import.test.ts` (tests): not ported yet: import is not built;
- `packages/tests/surrealdb/integration/query/api-http.test.ts` (tests): not ported yet: `api` is not built;
- `packages/tests/surrealdb/integration/query/api.test.ts` (tests): not ported yet: `api` is not built;
- `packages/tests/surrealdb/integration/query/gql.test.ts` (tests): ported to `packages/tests/surrealdb/integration/ported/query/gql.test.ts`, over WebSocket and HTTP as in 2.x: a `MATCH` answers its rows, and one with a bound variable, decoded with a schema;
- `packages/tests/surrealdb/integration/query/streaming-intent.test.ts` (tests): not ported yet: it waits for the row of `Query#stream` (`client`)
- `packages/tests/surrealdb/integration/query/streaming-views.test.ts` (tests): ported in part to `integration/client/streams.test.ts`: rows are the buffered rows, a failure comes after the rows before it, leaving part way leaves the connection usable.
- `packages/tests/surrealdb/integration/retry.test.ts` (tests): not ported yet: `query().retry()` waits for the row of `Query#retry` (`client`);
- `packages/tests/surrealdb/integration/trace.test.ts` (tests): not ported yet: it needs a SurrealDB 4.0 server, which the local and CI servers of the 3.0 tests are not, and waits for the row of `Query#trace` (`client`)
- `packages/tests/surrealdb/integration/transactions.test.ts` (tests): ported to `packages/tests/surrealdb/unit/client/tx-live-port.server.ts`, "transaction([...]), ported" on WebSocket, HTTP and both engines, and "withTransaction, ported", and to `integration/ported/transactions.test.ts`, wh...
- `packages/tests/surrealdb/unit/abort/helpers.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/abort/import-export-credentials.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/abort/import-export.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/abort/live-credentials.test.ts` (tests): not ported: it tests the credentials resolved for each request, which is `todo` with the rows of `as`.
- `packages/tests/surrealdb/unit/abort/query.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/api-http.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/auth/abort-authentication.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/auth/abort-session-authentication.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/auth/call-authentication.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/auth/connect-authentication.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/auth/renewal-authentication.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/auth/request-authentication.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/auth/request-credentials.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/auth/session-authentication.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/cbor2.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/collect.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/errors/server-error.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/import/import-failures.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/progress/import-export.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/schema-validation.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/streaming/intent.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/streaming/parity.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/streaming/results.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/streaming/trace.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/streaming/views.test.ts` (tests): not settled by its lane
- `packages/tests/surrealdb/unit/transaction.test.ts` (tests): ported to `packages/tests/surrealdb/unit/client/transaction-batch.test.ts` and `transaction-port.test.ts`, and as types in `packages/tests/surrealdb/typecheck/client/transaction.ts`: `notAList`, `notAQuery`, `retryShorthand`, `...
- `packages/tests/surrealdb/unit/utilities/compose-queries.test.ts` (tests): the joining of the queries, on lines of their own, with their bindings, is `transaction-batch.test.ts`;
- `packages/tests/surrealdb/unit/utilities/string-prefixes.test.ts` (tests): not ported: it tests the tags `s`, `d`, `r` and `u`, whose removal waits on a decision (their rows).
- `packages/tests/surrealdb/typecheck/check.ts` (tests): not settled by its lane

## 2.x test files whose port is missing or partial (48)

- `packages/tests/surrealdb/integration/abort-import-export-credentials.test.ts`: missing. not ported yet: import and export are not built, nor credentials for each request;
- `packages/tests/surrealdb/integration/abort-import-export.test.ts`: missing. not ported yet: import and export are not built;
- `packages/tests/surrealdb/integration/abort-live-credentials.test.ts`: missing. not ported: it tests the credentials resolved for each request, which is `todo` with the rows of `as`.
- `packages/tests/surrealdb/integration/authentication.test.ts`: missing. ported to `packages/tests/surrealdb/integration/ported/authentication.test.ts`, over WebSocket and HTTP: a root sign-in gives a `Redacted` access token, invalid credentials fail with `SurrealAuthenticationError`, a record ...
- `packages/tests/surrealdb/integration/codec/cbor.test.ts`: missing. not ported yet.
- `packages/tests/surrealdb/integration/codec/cbor2.test.ts`: missing. not ported yet: it needs a server that speaks `cbor.2`, from 4.0, which the local and CI servers of the 3.0 tests are not, and the client's choice of format (`DriverOptions.codecs`, `client`)
- `packages/tests/surrealdb/integration/codec/types40.test.ts`: missing. not ported yet: it needs a SurrealDB 4.0 server, which the local and CI servers of the 3.0 tests are not
- `packages/tests/surrealdb/integration/connection.test.ts`: missing. ported to `packages/tests/surrealdb/integration/ported/connection.test.ts`, on every target: `version` begins `surrealdb-`, `health` answers, `version` and `invalidate` need no namespace, `use` selects a namespace and a da...
- `packages/tests/surrealdb/integration/dynamic-authentication.test.ts`: missing. not ported yet: it tests credentials resolved for each call and on a schedule, which 3.0 does not have (its provider is asked after a reconnect and before a token expires);
- `packages/tests/surrealdb/integration/export.test.ts`: missing. not ported yet: export is not built;
- `packages/tests/surrealdb/integration/import.test.ts`: missing. not ported yet: import is not built;
- `packages/tests/surrealdb/integration/query/api-http.test.ts`: missing. not ported yet: `api` is not built;
- `packages/tests/surrealdb/integration/query/api.test.ts`: missing. not ported yet: `api` is not built;
- `packages/tests/surrealdb/integration/query/gql.test.ts`: missing. ported to `packages/tests/surrealdb/integration/ported/query/gql.test.ts`, over WebSocket and HTTP as in 2.x: a `MATCH` answers its rows, and one with a bound variable, decoded with a schema;
- `packages/tests/surrealdb/integration/query/streaming-intent.test.ts`: missing. not ported yet: it waits for the row of `Query#stream` (`client`)
- `packages/tests/surrealdb/integration/query/streaming-views.test.ts`: missing. ported in part to `integration/client/streams.test.ts`: rows are the buffered rows, a failure comes after the rows before it, leaving part way leaves the connection usable.
- `packages/tests/surrealdb/integration/retry.test.ts`: missing. not ported yet: `query().retry()` waits for the row of `Query#retry` (`client`);
- `packages/tests/surrealdb/integration/trace.test.ts`: missing. not ported yet: it needs a SurrealDB 4.0 server, which the local and CI servers of the 3.0 tests are not, and waits for the row of `Query#trace` (`client`)
- `packages/tests/surrealdb/integration/transactions.test.ts`: missing. ported to `packages/tests/surrealdb/unit/client/tx-live-port.server.ts`, "transaction([...]), ported" on WebSocket, HTTP and both engines, and "withTransaction, ported", and to `integration/ported/transactions.test.ts`, wh...
- `packages/tests/surrealdb/unit/abort/helpers.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/abort/import-export-credentials.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/abort/import-export.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/abort/live-credentials.test.ts`: missing. not ported: it tests the credentials resolved for each request, which is `todo` with the rows of `as`.
- `packages/tests/surrealdb/unit/abort/query.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/api-http.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/auth/abort-authentication.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/auth/abort-session-authentication.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/auth/call-authentication.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/auth/connect-authentication.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/auth/renewal-authentication.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/auth/request-authentication.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/auth/request-credentials.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/auth/session-authentication.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/cbor2.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/collect.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/errors/server-error.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/import/import-failures.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/progress/import-export.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/schema-validation.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/streaming/intent.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/streaming/parity.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/streaming/results.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/streaming/trace.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/streaming/views.test.ts`: missing. not settled by its lane
- `packages/tests/surrealdb/unit/transaction.test.ts`: missing. ported to `packages/tests/surrealdb/unit/client/transaction-batch.test.ts` and `transaction-port.test.ts`, and as types in `packages/tests/surrealdb/typecheck/client/transaction.ts`: `notAList`, `notAQuery`, `retryShorthand`, `...
- `packages/tests/surrealdb/unit/utilities/compose-queries.test.ts`: missing. the joining of the queries, on lines of their own, with their bindings, is `transaction-batch.test.ts`;
- `packages/tests/surrealdb/unit/utilities/string-prefixes.test.ts`: missing. not ported: it tests the tags `s`, `d`, `r` and `u`, whose removal waits on a decision (their rows).
- `packages/tests/surrealdb/typecheck/check.ts`: missing. not settled by its lane

## Left open after the remediation wave

The two outside reviews of the commit before the switch confirmed fourteen blocking and high findings and fifteen of medium or low weight (`v3/TRACE.md`, "The remediation wave"). All fourteen are closed. What is left of them, and of the others:

- High, row 10, a written call answered after its deadline: closed over WebSocket only. The embedded engines carry no compensation, so a `begin`, a live registration or an `attach` that an engine answers after the caller's deadline is not undone. That a clean-up ends with its socket is held by the wire, not by a test: a socket routes only the ids it framed, and a call id is never made twice, so no answer on a new socket can reach a clean-up of an old one. The test that claimed it could not fail for the mistake it named and is deleted.
- Low, a refused `attach` in a handshake, at a restore, leaves the client's session open: the transport reports the refusal (B-R08's transport half is fixed), but `Surreal.ts` does not mark the session closed.
- Low, the wait for a background start is taken off a plain call's deadline and, since the final fixes, off a streamed query's, but not off the `version` a feature check asks.
- Low, `newSession` interrupted while its `attach` is in flight: an `attach` answered after its deadline is detached, but no test interrupts one.
- Low, the WebAssembly worker's frame reader is now built only after the worker answers, but no test fails without that change.
- Not built: a read-only session view on the transport contract, the sound fix of the earlier finding N03. A transport is still handed what it needs of a session through the contract's mutable shapes.
- Not built: a type that makes a transport which ignores a call's check fail to compile (a `Call` with `recheck?: never`). The check is proved by tests in every transport.

## Left open after the final fixes

- The embedded engines carry no clean-up for a call they answer after its deadline. This is already decided: decision 19's amendment says the embedded engines and HTTP carry no compensation, and only a call over WebSocket is undone. It is listed here so that it is not taken for an oversight.
- Unproven: a suspicion that `withTransaction` could repeat a conflict made by a hook after the body caught a server conflict in the same attempt. No test or probe has shown it; it is recorded to be checked, not as a defect.
- When a streamed query's client limit and the transport's own timeout fall at the same instant, the client's fallback may answer instead of the transport's; both fail with `SurrealTimeoutError({ sent: true })`.
- The matrix was not run on 2.7.0 or 3.1.0 or 3.2.0 at the final fixes.
- `unit/machine/server.integration.ts`, "reconnect on disconnect", can race: on a 3.0.0 server its `RETURN 1` was once answered before the server stopped, so the call ended with a result where the test expects it terminated. It passed on the next run. The test does not yet make sure the call is still waiting when the server stops.

## `fetch` on a live query is refused by 4.x servers

A regression against decision 8: 2.2.2's live `fetch` worked on a 4.0 server, and 3.0's does not. For `fetch`, `live` writes `FETCH type::fields(<binding>)` (`packages/sdk/src/Live.ts`, line 205), and a 4.0.0 server refuses the query: "LIVE query cannot be served: its clauses do not compile: a FETCH path did not resolve: Invalid query: Projection function 'type::fields' argument could not be resolved to a field path". The same server accepts `FETCH <field>` written out, and a plain `SELECT … FETCH type::fields($f)`. The test is gated from 4.0.0 on (`liveFetchBefore4` in `integration/server-version.ts`): `integration/client/tx-live.test.ts`, "fetch: the links named are fetched into each event's value". The fix is to send a form every supported server takes; writing field names into the text needs its own care, and is not done.

## Behaviour on 2.x servers

The integration suite gates these by server version; on SurrealDB 3.3.4 each runs and passes.

- After a reconnect to a 2.x server (2.2.7, 2.3.7, 2.7.0), a session's variables are not restored, as in 2.2.2: the restore sets them before it authenticates (decision 24, which 2.2.2's own restore order matches), and a 2.x server refuses `let` on a socket that is not yet signed in. Gated before 3.0.0: `integration/ported/protocol.test.ts`, "reconnect on disconnect: the client reconnects, and its session is restored". A candidate improvement over 2.2.2, for the owner to rule on.
- On a 2.x server (2.2.7, 2.3.7, 2.7.0), a failed transaction's cause has no kind, so it cannot be the tagged class a 3.x server's would be: `unit/client/tx-live-port.server.ts`, "a failure rolls back every query, and is the error that made it fail", is gated before 3.0.0. The cause itself is found by 2.2.2's one pattern (decision 25, ruling 14), proved on 2.3.7 by `integration/ported/transactions.test.ts`, "fails with the failure of a constraint, and keeps everything which was there".

## Removed without a recorded decision, for the owner to rule on

These twelve rows of `v3/PARITY.md` are `removed` with a reason, but no decision of `v3/DECISIONS.md` and no ruling stands behind the removal:

- `queryParams`
- `Version`
- `Nullable`
- `DataStream`
- `FetchOptions`
- `VersionInfo`
- `mergeBindings`
- `DeletePromise#version`
- `RelatePromise#version`
- `CredentialedRequestOptions.dialect`
- `DriverOptions.codecOptions`
- `packages/tests/surrealdb/unit/utilities/merge-bindings.test.ts`

## Development dependencies nothing imports

The root `package.json` keeps five development dependencies that nothing in the repository imports: `signale`, `@types/signale`, `esbuild`, `esbuild-plugin-tsc` and `bun-types`. Removing them re-resolves other packages in `bun.lock`, so they stay until a change of the lockfile is wanted for its own sake.

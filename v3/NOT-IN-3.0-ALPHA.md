# Not in 3.0.0-alpha

What the first alpha of 3.0 does not have. A row of `v3/PARITY.md` still marked `todo` is listed here by its name, as `` - `name` (lane): reason ``, and no other row is; `bun run v3:parity` checks both. No row is `todo`, so none is listed. What else is here either waits on something outside this repository or is a known issue of a release, carried to the next; what was once here and is not is history, in `v3/TRACE.md`, "What this slice did not prove".

## Reading the current evidence

The [alpha.11 parity index](PARITY-PROOFS.md) supersedes the original
137-row sample. All 651 retained rows have a recorded witness for each
required side. The other 197 rows have explicit removal decisions.
[Historical defects](DEFECTS.md) count faults in 2.2.2 only. The
[release ledger](GOAL.md#ledger) also tracks improvements made during
the port.

The fresh Bun 1.4.5 resolution work is complete. The hoisted workspace
and separate declaration inputs allow the Expo bundle and Agent Memory
build to run again. Expo compilation alone gives no device-runtime result.

## Limits to keep testing

- Chromium runs portable files on the workflow servers. The ten host-only integration files need a process, filesystem, installed native engine or special server flags. The [browser inventory](../scripts/v3-browser-scope.ts) lists each reason. The runner checks actual omissions against that list.
- MEDIUM. Browser request streams need a supported HTTP transport. Chromium refused streamed imports over HTTP/1.1. Use a bounded byte array or Blob where streaming requests are unavailable. The integration suite covers both the ordinary endpoint and a loopback HTTP/2 relay.
- MEDIUM. A client can close before a native statement has finished using its files. Use `ownedNodeStorage` in an enclosing scope and await its release before reusing a path. The wait bounds observation, not native startup or execution. Use the [recovery rehearsal](../packages/node/README.md) when moving 3.x data to a new directory.
- LOW. The standalone `@surrealdb/cbor` 2.0.0-alpha.4 reader returns padded indefinite strings on the two #746 inputs. Both SQON and the built SDK read the exact five bytes and nine characters with their own reader. Keep the direct dependency under separate review.
- LOW. The mapper classifies declared and undeclared throws, but an engine such as 3.3.4 still supplies only the message of the thrown value. The SDK leaves interpretation to the statement producer.
- LOW. A page cannot read response headers a cross-origin endpoint does not expose. A manual redirect can have status zero. `api::invoke` returns the handler headers in its result. A binary handler can also put the receipt in its response body. Both routes have browser assertions.
- LOW. The HTTP timeout assertion now starts after setup and the live cleanup test checks the surviving registration. The reconnect fixture awaits shutdown before removing storage. Continue to track intermittent failures under load.
- LOW. A record id key of a `d`, `s`, `u` or `r`, alone or after digits (`t:⟨d⟩`, `t:⟨1d⟩`), prints delimited where the server prints it bare: SurrealDB 2.2.7, 2.3.7 and 2.7.0 misread it inside `r"…"`, as `toSurqlString` writes a record id (decision 26). It can print bare once no supported server is a 2.x.
- MEDIUM. Native `run` cannot safely join an interactive transaction on the tested 3.3.5, 4.0.2 and nightly servers. Use a bound query or typed statement for a function inside a transaction. See decision 12 and `MIGRATING.md`.
- LOW. Preserving the kind of an integral float on read requires an explicit CBOR or shaped codec option. A consumer schema expecting a primitive number must account for `Float` when opting in. Plain JSON and the embedded engines cannot promise this distinction.
- LOW. `@surrealdb/sqon` and `@surrealdb/memory` still declare a TypeScript peer range from 5.0, below the 5.9 that every type test runs from; decision 7 sets the floor of the client, whose range says 5.9.
- LOW. The interactive conflict schedules reached commit before reporting a conflict. A separate competing statement produced a structured failure on 3.1.6 through 3.3.5 and a server retry on the tested 4.x builds. See the version table in `v3/GOAL.md`.

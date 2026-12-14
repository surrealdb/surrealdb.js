# Not in 3.0.0-alpha

What the first alpha of 3.0 does not have. A row of `v3/PARITY.md` still marked `todo` is listed here by its name, as `` - `name` (lane): reason ``, and no other row is; `bun run v3:parity` checks both. No row is `todo`, so none is listed. What else is here either waits on something outside this repository or is a known issue of a release, carried to the next; what was once here and is not is history, in `v3/TRACE.md`, "What this slice did not prove".

## Waiting on what is outside this repository

- The regeneration of `bun.lock` with Bun 1.4.5: it waits until the Expo bundle and the Agent Memory build, which are outside this repository, survive the re-resolution it makes.

## Known in the 3.0.0-alpha.7 candidate

- MEDIUM. Of the 650 `done` rows of `v3/PARITY.md`, 137 were sampled by breaking the code each cites and running its proof; the 33 whose proof did not fail are fixed, and about 510 are not yet sampled.
- MEDIUM. In Chromium, 26 of the 57 integration test files run in the page, over WebSocket and HTTP, against a server the runner starts; the other 31 need Node or Bun, as `v3/TRACE.md` lists. Under Bun and Node 22.19 every file runs.
- LOW. The Chromium unit and integration suites are still advisory.
- LOW. The mapper classifies declared and undeclared throws, but an engine such as 3.3.4 still supplies only the message of the thrown value. The SDK leaves interpretation to the statement producer.
- LOW. In a page, a `DEFINE API` handler's response headers cannot be read through `/api`, because SurrealDB 3.3.4's `Access-Control-Expose-Headers` names only its own; by `api::invoke` they arrive. Recorded as a finding of the Chromium run.
- LOW. Under load on one machine, two integration tests have each failed once and passed on every run after: an HTTP test of an API call's limit (40 times of 40) and a live-query test (the next full run, and 4 runs of its file).
- LOW. A record id key of a `d`, `s`, `u` or `r`, alone or after digits (`t:⟨d⟩`, `t:⟨1d⟩`), prints delimited where the server prints it bare: SurrealDB 2.2.7, 2.3.7 and 2.7.0 misread it inside `r"…"`, as `toSurqlString` writes a record id (decision 26). It can print bare once no supported server is a 2.x.
- LOW. Protocol conformance on 3.3.5, 4.0.2 and nightly (4.2.0-nightly+20261212.a143c72) still has four expected failures per engine, two on each transport. The RPC run scenario and integral float round trip remain open. With the v0.15.0 vectors and runner fix at `d9cd1f10`, 3.3.5 passed 85 and skipped 59. The newer engines passed 87 and skipped 57, including both plain CBOR sized-number cases among the passes.
- LOW. `@surrealdb/sqon` and `@surrealdb/memory` still declare a TypeScript peer range from 5.0, below the 5.9 that every type test runs from; decision 7 sets the floor of the client, whose range says 5.9.
- LOW. Two concurrent WebSocket schedules on 3.0.5 through nightly reported conflicts at commit. Neither produced a statement-time conflict. The latter remains covered by the scripted transport only (decision 37). See the version table in `v3/GOAL.md`.

# Not in 3.0.0-alpha

What the first alpha of 3.0 does not have. A row of `v3/PARITY.md` still marked `todo` is listed here by its name, as `` - `name` (lane): reason ``, and no other row is; `bun run v3:parity` checks both. No row is `todo`, so none is listed. What else is here either waits on something outside this repository or is a known issue of a release, carried to the next; what was once here and is not is history, in `v3/TRACE.md`, "What this slice did not prove".

## Waiting on what is outside this repository

- Check 14 of `v3/GOAL.md` passes through an adapter: `effect-surrealkit`'s content mapper (surrealkit `v1.0.0-rc.2`) renders its own statement type, which the fixture adapts to 3.0's protocol. A mapper that renders the protocol itself, and a published `effect-surrealkit` the fixture's CI job can install, are outside this repository.
- The regeneration of `bun.lock` with Bun 1.4.5: it waits until the Expo bundle and the Agent Memory build, which are outside this repository, survive the re-resolution it makes.

## Known in 3.0.0-alpha.6, for alpha.7

- MEDIUM. Of the 650 `done` rows of `v3/PARITY.md`, 137 were sampled by breaking the code each cites and running its proof; the 33 whose proof did not fail are fixed, and about 510 are not yet sampled.
- MEDIUM. In Chromium, 26 of the 57 integration test files run in the page, over WebSocket and HTTP, against a server the runner starts; the other 31 need Node or Bun, as `v3/TRACE.md` lists. Under Bun and Node 22.19 every file runs.
- LOW. Three jobs of CI do not gate it yet: the Chromium unit suites, the Chromium integration set, and the `.surql` mapper fixture.
- LOW. A `THROW` in a `.surql` statement reaches `classify` only as a `SurrealThrownError` with the server's message: SurrealDB 3.3.4 sends no other detail of the thrown value, so a typed error for each `THROW` waits on the server.
- LOW. In a page, a `DEFINE API` handler's response headers cannot be read through `/api`, because SurrealDB 3.3.4's `Access-Control-Expose-Headers` names only its own; by `api::invoke` they arrive. Recorded as a finding of the Chromium run.
- LOW. Under load on one machine, two integration tests have each failed once and passed on every run after: an HTTP test of an API call's limit (40 times of 40) and a live-query test (the next full run, and 4 runs of its file).
- LOW. A record id key of a `d`, `s`, `u` or `r`, alone or after digits (`t:⟨d⟩`, `t:⟨1d⟩`), prints delimited where the server prints it bare: SurrealDB 2.2.7, 2.3.7 and 2.7.0 misread it inside `r"…"`, as `toSurqlString` writes a record id (decision 26). It can print bare once no supported server is a 2.x.
- LOW. The conformance suite runs on the 3.3 line only: the runner of surrealdb-protocol v0.15.0, as v0.14.0's did, starts its server with the experimental capability `files` (`SURREAL_CAPS_ALLOW_EXPERIMENTAL=files`), which SurrealDB 4.0.0, 4.0.1 and the nightly build refuse, so there no scenario's server starts.
- LOW. `@surrealdb/sqon` and `@surrealdb/memory` still declare a TypeScript peer range from 5.0, below the 5.9 that every type test runs from; decision 7 sets the floor of the client, whose range says 5.9.
- LOW. Where a server reports the conflict of an interactive transaction, for a statement or at its commit, is not recorded by version. `retryConflicts` repeats either, and a statement's conflict whatever its `classify` made of it (decision 37), which the unit tests show against a scripted transport; the server test, `integration/client/tx-live.test.ts`, makes a conflict at commit only.
- LOW. `v3/SIZE.md` holds the sizes measured for alpha.1: 117.8, 128.2 and 122.3 KiB gzipped for its three programs. `bun run v3:size` writes the file again each time it runs, and no release since has committed what it wrote. Measured on one machine with Bun 1.4.5, alpha.5 is 118.6, 129.0 and 123.2 KiB, and alpha.6 is 118.9, 129.3 and 123.1 KiB.

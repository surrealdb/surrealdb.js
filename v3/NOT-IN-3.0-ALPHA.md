# Not in 3.0.0-alpha

What the first alpha of 3.0 does not have. A row of `v3/PARITY.md` still marked `todo` is listed here by its name, as `` - `name` (lane): reason ``, and no other row is; `bun run v3:parity` checks both. No row is `todo`, so none is listed. What else is here either waits on something outside this repository or is a known issue of a release, carried to the next; what was once here and is not is history, in `v3/TRACE.md`, "What this slice did not prove".

## Waiting on what is outside this repository

- Check 14 of `v3/GOAL.md` passes through an adapter: `effect-surrealkit`'s content mapper (surrealkit `v1.0.0-rc.2`) renders its own statement type, which the fixture adapts to 3.0's protocol. A mapper that renders the protocol itself, and a published `effect-surrealkit` the fixture's CI job can install, are outside this repository.
- The regeneration of `bun.lock` with Bun 1.4.5: it waits until the Expo bundle and the Agent Memory build, which are outside this repository, survive the re-resolution it makes.

## Known in 3.0.0-alpha.2, for alpha.3

- MEDIUM. Of the 650 `done` rows of `v3/PARITY.md`, 137 were sampled by breaking the code each cites and running its proof; the 33 whose proof did not fail are fixed, and about 510 are not yet sampled.
- MEDIUM. In Chromium, 26 of the 57 integration test files run in the page, over WebSocket and HTTP, against a server the runner starts; the other 31 need Node or Bun, as `v3/TRACE.md` lists. Under Bun and Node 22.19 every file runs.
- LOW. Three jobs of CI do not gate it yet: the Chromium unit suites, the Chromium integration set, and the `.surql` mapper fixture.
- LOW. A `THROW` in a `.surql` statement reaches `classify` only as a `SurrealThrownError` with the server's message: SurrealDB 3.3.4 sends no other detail of the thrown value, so a typed error for each `THROW` waits on the server.
- LOW. Over WebSocket, `signin` right after `SurrealClient.connect` logs "a session was restored unauthenticated after a reconnect" on the first connection, when no reconnect has happened.
- LOW. Over WebSocket, a namespace and database given to `connect` must already exist, where an explicit `use()` creates them; whether 2.2.2 created them there is not yet checked.
- LOW. In a page, a `DEFINE API` handler's response headers cannot be read through `/api`, because SurrealDB 3.3.4's `Access-Control-Expose-Headers` names only its own; by `api::invoke` they arrive. Recorded as a finding of the Chromium run.
- LOW. Under load on one machine, two integration tests have each failed once and passed on every run after: an HTTP test of an API call's limit (40 times of 40) and a live-query test (the next full run, and 4 runs of its file).

# Not in 3.0.0-alpha

What the first alpha of 3.0 does not have. A row of `v3/PARITY.md` still marked `todo` is listed here by its name, as `` - `name` (lane): reason ``, and no other row is; `bun run v3:parity` checks both. No row is `todo`, so none is listed. What else is here either waits on something outside this repository or is a known issue of a release, carried to the next; what was once here and is not is history, in `v3/TRACE.md`, "What this slice did not prove".

## Waiting on what is outside this repository

- The regeneration of `bun.lock` with Bun 1.4.5: it waits until the Expo bundle and the Agent Memory build, which are outside this repository, survive the re-resolution it makes.

## Known in 3.0.0-alpha.9

- MEDIUM. Of the 650 `done` rows of `v3/PARITY.md`, 137 were sampled by breaking the code each cites and running its proof; the 33 whose proof did not fail are fixed, and about 510 are not yet sampled.
- MEDIUM. The [alpha.8 Chromium run](https://github.com/benpsnyder/surrealdb.js/actions/runs/49210070928/job/151390093271) ran 26 of 63 integration files in the page. The new HTTP batch and session isolation fixtures use the shared host and now run in the page too. The candidate run covered 28 of 65 files. Of 496 cases, 276 passed, 218 were skipped and two matched existing browser findings. The other 37 files still require a host or do not bundle.
- LOW. The Chromium unit and integration suites are still advisory.
- LOW. The mapper classifies declared and undeclared throws, but an engine such as 3.3.4 still supplies only the message of the thrown value. The SDK leaves interpretation to the statement producer.
- LOW. In a page, a `DEFINE API` handler's response headers cannot be read through `/api`, because SurrealDB 3.3.4's `Access-Control-Expose-Headers` names only its own; by `api::invoke` they arrive. Recorded as a finding of the Chromium run.
- LOW. The HTTP timeout assertion now starts after setup and the live cleanup test checks the surviving registration. The reconnect fixture awaits shutdown before removing storage. Continue to track intermittent failures under load.
- LOW. A record id key of a `d`, `s`, `u` or `r`, alone or after digits (`t:⟨d⟩`, `t:⟨1d⟩`), prints delimited where the server prints it bare: SurrealDB 2.2.7, 2.3.7 and 2.7.0 misread it inside `r"…"`, as `toSurqlString` writes a record id (decision 26). It can print bare once no supported server is a 2.x.
- MEDIUM. Native `run` cannot safely join an interactive transaction on the tested 3.3.5, 4.0.2 and nightly servers. Use a bound query or typed statement for a function inside a transaction. See decision 12 and `MIGRATING.md`.
- LOW. Preserving the kind of an integral float on read requires an explicit CBOR or shaped codec option. A consumer schema expecting a primitive number must account for `Float` when opting in. Plain JSON and the embedded engines cannot promise this distinction.
- LOW. `@surrealdb/sqon` and `@surrealdb/memory` still declare a TypeScript peer range from 5.0, below the 5.9 that every type test runs from; decision 7 sets the floor of the client, whose range says 5.9.
- LOW. The interactive conflict schedules reached commit before reporting a conflict. A separate competing statement produced a structured failure on 3.1.6 through 3.3.5 and a server retry on the tested 4.x builds. See the version table in `v3/GOAL.md`.

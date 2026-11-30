# Not in 3.0.0-alpha

What the first alpha of 3.0 does not have. A row of `v3/PARITY.md` still marked `todo` is listed here by its name, as `` - `name` (lane): reason ``, and no other row is; `bun run v3:parity` checks both. No row is `todo`, so none is listed. What else is here either waits on something outside this repository or is a known issue of a release, carried to the next; what was once here and is not is history, in `v3/TRACE.md`, "What this slice did not prove".

## Waiting on what is outside this repository

- Check 14 of `v3/GOAL.md`, a `.surql` file through a content mapper that targets 3.0: it waits for such a mapper, which is outside this repository.
- The regeneration of `bun.lock` with Bun 1.4.5: it waits until the Expo bundle and the Agent Memory build, which are outside this repository, survive the re-resolution it makes.

## Known in 3.0.0-alpha.1, for alpha.2

- MEDIUM. Closing the Node engine waits for a statement in flight to finish, because the native engine is released only once its storage is closed; the call is still reported as ended by the close.
- MEDIUM. A live query whose clean-up `KILL` the server refuses with a transaction conflict stays registered, because a clean-up is sent once and never retried.
- MEDIUM. The Node-suites runtime job exits non-zero though no test fails, so it does not gate CI.
- MEDIUM. Roughly one cited proof in ten in `v3/PARITY.md` does not yet exercise its row, and those proofs are being strengthened.
- LOW. `gql()` on SurrealDB 3.2.0 is gated, because the 3.0 suite's server does not enable that version's experimental `gql` capability.
- LOW. The HTTP transport's endpoint renewal gives the resent request only what is left of the call's deadline, as WebSocket's does, but no test of its own proves the HTTP path.
- LOW. The client's half of the undo of a result its caller never read has no test that fails without it; the connection's half has one.
- LOW. The `statusText` of a refused transfer sent through `XMLHttpRequest`, the browser's upload path, is set but not tested, since that needs a browser.
- LOW. The reason on the 2.2.7 gate of the batch-conflict test reads as if both writes were applied, while that server acknowledges both and loses one.
- LOW. A server test whose server is slow to start can fail its whole file, because some setup hooks allow 5 seconds while the server is given 30.
- MEDIUM. The integration suites run under Bun only. On Node 22.19 and in Chromium the unit suites run, and a smoke program runs against a server.
- LOW. Chromium's URL parser accepts `ws://not a host` and `http://not a host`, so the address guards of decision 34 let such an address through there, where Bun and Node refuse it: two unit tests, recorded as findings of the Chromium run.
- LOW. In a run beside two others on one machine, an HTTP integration test of an API call's limit once failed to connect to its server; it then passed 40 times of 40.
- LOW. `bun run v3:parity` matches a cited title only to a declared test, describe block or type test's reason, but a slot in a template title (`%s`, `${…}`) still matches any text there.

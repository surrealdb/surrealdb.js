# Goal: `surrealdb` 3.0, Effect-native, on one branch

This is the one goal file. The driver session works from it and hands each lane its part. Rules for every agent are in [`AGENTS.md`](../AGENTS.md).

## The outcome

Branch `v3-effect` of this fork holds a complete, working port of the SDK at 2.2.2 to the design in [`DECISIONS.md`](DECISIONS.md) and [`SHAPE.md`](SHAPE.md), proved in the way [`TYPES.md`](TYPES.md) sets out and recorded in [`TRACE.md`](TRACE.md). Other projects install it straight from the branch. When it is finished it is frozen as a reference and offered upstream as a series of small pull requests, each mergeable alone. The monolith itself is never merged.

## Done means all of these

Each line is a command or a file that anyone can check. The driver ticks the ledger at the end of this file; nobody else edits it.

| # | Check |
| --- | --- |
| 1 | `bun ci`, `bun run qc`, `bun run build` and CI's type-check (`bun run qts --project packages/tests/surrealdb/typecheck/tsconfig.json`, which is TypeScript 7.1) pass. `bun run qts` reports no error outside the baseline, which under TypeScript 7.1, when the native packages are not built, is TS2307 in the two demos that import the native builds (`AGENTS.md` names them). Those errors hide every declaration error, so `bun run qts:unbuilt`, which leaves out only those two files, must report none |
| 2 | `bun run v3:target` passes: the examples in `packages/tests/surrealdb/typecheck/target` compile against the built `surrealdb`, and every marked line there fails as marked |
| 3 | `bun run v3:imports` passes: no `effect` import in `packages/sqon`, `packages/connection` or the WASM worker script; elsewhere only what is tagged `@stability stable`; the client imports Effect by module path and loads no schema module outside `./schema`, but for the decoder's one lazy import; no entry copies the core |
| 4 | `bun run v3:types` and `bun run v3:types:built` pass, and `v3/TRACE.md` has a row for every decision. Each decision that `v3/TYPES.md` says a type can enforce is enforced by a type and has a negative type test under `packages/tests/surrealdb/typecheck`. No row is marked `planned` |
| 5 | Each decision, or part of one, that a type cannot enforce has a run-time test named in `v3/TRACE.md`, and `bun run v3:unit` passes with no network. The machine has a property test that no call is written twice and every call settles once. Timing and failure are tested under a test clock: one test is named for each of issues #749, #750, #751, #752 and #753, one for a timer longer than 2³¹ ms, one for 500 buffered live events followed by a kill, and one that finds no live fiber after the client closes |
| 6 | `bun run test`, `bun run test:wasm` and `bun run test:node` pass on the ported suites, on every server version CI lists |
| 7 | `bun run test:conformance` passes on WebSocket and HTTP through a 3.0 driver in this repository |
| 8 | `v3/PARITY.md` has no row marked `todo` |
| 9 | `bun run v3:link` passes: a pnpm project with default settings installs `surrealdb` from this branch and imports it under Node 22.19, from both an ES module and a CommonJS file |
| 10 | `bun run v3:size` writes `v3/SIZE.md`: gzipped size of a minimal WebSocket client, the same with a schema, and the Promise facade, each beside 2.2.2 |
| 11 | The suites in check 6 run on Node 22.19, Bun and Chromium, and a smoke test runs on Cloudflare's `workerd`. React Native and Deno are recorded in `v3/PARITY.md` as tested or not tested |
| 12 | `MIGRATING.md` maps every 2.x call in `v3/PARITY.md` to its 3.0 form |
| 13 | The cleanup in phase 4 is complete |
| 14 | A fixture imports a `.surql` file through a content mapper that targets 3.0, runs it with `execute`, and is type-checked with `tsc --runExternalCode`, which only this fixture enables (decision 11). Owned by `tests`. It waits for a content mapper that targets 3.0; until then it is open, and no other check depends on it |

## Phases

Phases 0 to 3 are done. Their steps are told as they happened. Before the switch the 3.0 code was built beside the 2.x code in temporary directories, one level down, with temporary exports of its own, and the target declarations lived in `v3/`; the switch moved the code up one level and the target's examples into `packages/tests/surrealdb/typecheck/target`. The paths below are the ones the code has now.

### Phase 0: foundation. The driver alone, on `v3-effect`.

1. **Toolchain.** With Bun 1.4.5, pinned in `packageManager` and in every workflow: type-check with TypeScript 7.1 (`7.1.0-beta`), as the merged branch `prefer-typescript-7-1` set it up, and keep that branch's CI type-check matrix; add `effect@4.1.7` as a dev dependency of the workspace and a peer of `packages/sdk`. A build tool that cannot run on TypeScript 7.1 keeps its own TypeScript. Record the Node floor in each `package.json`.
2. **Scripts.** `v3:target`, `v3:imports`, `v3:types`, `v3:types:built`, `v3:unit`, `v3:link` and `v3:size` were added. `v3:target` type-checked the target declarations, and since the switch type-checks the examples against the real package. `v3:types` type-checks `packages/tests/surrealdb/typecheck` against the source, and `v3:types:built` against the built declarations. `v3:unit` runs the tests that need no server.
3. **Linkability.** Give each published package a `prepare` script that builds it when it is installed from git and does nothing when its `dist` is already present. Make `surrealdb` install with pnpm's default `blockExoticSubdeps`: its `workspace:^` dependency on `@surrealdb/sqon` resolved to a git sub-dependency, and the build already inlines sqon, so the dependency moves to `devDependencies`. Prove it with `v3:link`.
4. **Parity inventory.** Write `v3/PARITY.md`: one row for every public export, every method of `Surreal`, the session, the transaction and each builder, every configuration option and every test file at 2.2.2. Columns: 2.x name, 3.0 form, owning lane, status (`todo`, `done`, `removed: reason`). Nothing may be dropped silently.
5. **Skeletons.** `packages/connection` and the temporary directories were created with empty entry files and temporary exports, so that every lane started from a branch that built.
6. **CI.** Make the `Check` workflow run on pushes to `v3-effect`, with every `v3:*` gate but `v3:link`, and the 3.0 type tests against the built declarations from TypeScript 5.9 up. The fork's owner enables Actions.
7. **Baseline.** Record in the ledger what passes at the first commit: `bun ci` and `bun run qc` pass; `bun run qts` reports the 5 baseline errors.
8. Push `v3-effect`. Check 1 must pass.

### Phase 1: contracts. In order, before any lane fans out.

1. The machine's types (`packages/connection/src/index.ts`): the brands, the witness types of a call, the send boundary, the evidence of the handshake, the owner of every value, the inputs of each phase, and the negative type tests that go with them.
2. `packages/sdk/src/transport/Transport.ts`: the transport, the operations inside each capability, the connection each belongs to, and the exact type of each layer.
3. `errors.ts`, the brands, the capability services and the type surface of `index.ts`, matching the target declarations, with an equality test of each operation's error union and requirements.
4. The typed statement (`Statement.ts`) and `execute`, in the client and in the target.

The `contracts` slice, on `v3-lane/contracts`, lands all four, with the amended decisions 6, 11, 18, 30, 31, 33, 36 and 37.

The driver merges each. After this a contract changes only through the driver. A contract is not landed until its negative type tests are in its lane's directory under `packages/tests/surrealdb/typecheck` and its rows are in `v3/TRACE.md`.

### Phase 2: lanes, in parallel.

| Lane | Branch | Owns | Starts after |
| --- | --- | --- | --- |
| `values` | merged four times: the value fixes, the strict wire check, datetime text and record id keys by the server's rules; at the third, the 2.x sqon tests ported, sqon's surface pinned, and D35; at the fourth, the proofs of D18, D19, D22 and D23 | `e0848ee` |
| `machine` | merged four times: the completed contract and `withConnection`; at the third, the whole-connection property on every format, the 2.x engine tests ported, a server suite with no client; at the fourth, a gate only the machine makes (F33), the properties on a fixed seed, and a live notification of any value (D39) | `3ba6a65` |
| `transport` | merged five times: the WebSocket and HTTP layers; at the third, the WebSocket transport on `withConnection`, 2.2.2's reconnect schedule, a call checked again when it is sent, in both transports, though no client call carries a check yet (N08), the 401 retry through the provider, a span for each RPC call; at the fourth, a caller's own sign-in kept from the provider in restore and renewal (F02, N01 proved by `unit/transport/http-renew.test.ts`), restore reports with their refusals, closing HTTP ends dispatch, `health` by `GET /health`, `shaped` over HTTP, F15, F29, F34, F35, F38. At the fifth, the shared and bounded 401 renewal (N01), a refused restore call dropped (N02), `health` under the limit (N06), the ledger's own copy of a variable (N16), `/rpc` appended (ruling 10), the call's own deadline (ruling 12), one retry of a 503 with `Retry-After` | `70471e8` |
| `client` | merged five times: `Surreal` and its layers; at the third, `queryAnswers`, `queryStream`, `queryTraced`, `gql`, `auth`, the session's state, `reset`, `revoke`, `pgsql`, `mysql`, `fork`, `supports`, `startup` and the builder clauses as options; at the fourth, each body checked against its type (F05), a failed background start fails every later call (F03), one deadline for the start and the call, the provider handed over after the client's sign-in, `delete` answers what it deleted, `liveOf` with the buffer alone. At the fifth, no row for `NONE` (N12), the SDK's own copy of a variable (N16), the deadline handed to the transport (ruling 12), a call checked again when it is written (N08), `LIVE_ACTIONS` | `cb47bcb` |
| `promise` | merged four times: `SurrealClient` over one `ManagedRuntime`; at the third, `connect` by address, a server suite, `MIGRATING.md`, the decoder getter fix; at the fourth, `return()` of an iterator that waits (F22), transaction options read by name (F09), F05's comments. The narrowed `liveOf` was mirrored at the merge | `1c5552f` |
| `engines` | merged four times: `NodeEngine.layer`, `WasmEngine.layerLocal` and `layerWorker`; at the third, the engine-version test, the worker's close limit, both WASM layers in headless Chrome; at the fourth, the live router bounded (F20), a worker's death latched (D34), a transaction id only from a UUID, `effect` a peer (F43), the engine options proved | `709e728` |
| `tests` | merged five times: `TestTransport`, the fault tests, the conformance driver and the harness; at the third, the conformance gate, the type-check mappings, the client fault test, 2.x integration tests ported; at the fourth, F45 to F51, a fault test that counts fibers, the scripted transport's wire check, the expression, template and `gql` ports. At the fifth, a `failing` mark judged by its failure (N19), the conformance driver's `KILLED` (N21), `v3:parity` checking exports (F44), `version` on `create` and `insert`, the harness's 30 s wait, the engines' copies of the core dropped | `9f82a43` |
| driver | `v3-effect` | everything else: root files, `scripts/`, `.github/`, `v3/`, `README.md`, `MIGRATING.md`, `demo/`; `packages/tests/surrealdb/*/driver/**` | |

Under `packages/tests/surrealdb`, the directories `typecheck/<lane>/` and `unit/<lane>/` belong to the lane they are named for. So a lane lands the type tests and the unit tests of its own contract, in phase 1 and after, without touching another lane's paths.

What each lane delivers:

- **`values`.** The three value fixes and the strict wire check of decision 26, each with vectors. The conformance value vectors pass.
- **`machine`.** Decisions 16, 17, 31 and the machine's half of 18 to 24. What a type can enforce is a type with a negative type test: the state of a call, the gate of each phase, the outcome each state allows. What a type cannot enforce is a transition with a test. No timers, no I/O, no module-level state. A property test drives random inputs and asserts that no call is written twice and every call settles exactly once.
- **`transport`.** The WebSocket transport: socket adapter, the synchronous section of decision 18, supervisor, reconnect by `Schedule`, heartbeat, protocol negotiation in the 2.x order, session restore by decision 24. The HTTP transport with the 2.x header and format rules. Each layer provides exactly the capabilities its transport has, and takes its own address type (decisions 30 and 34). An error is built from the machine's outcome, never from a guess (decision 31). Every fiber runs through a `FiberHandle`, a `FiberSet` or a scope.
- **`client`.** `Surreal`, sessions, the record operations, `query` and `queryRows`, both transaction shapes, live queries, decoding, telemetry spans, and the `./schema` entry. Every operation has its exact error union with an equality test (decision 32), its capability in its requirements (decision 30) and branded or sealed ids, names and tokens (decision 29). A transaction's calls require their own transaction, and the handle is revoked when it ends: the check is made when a call or a stream runs, and tests cover a call run through a captured context, from an outer finalizer, from a pulled stream and from a forked fiber (decision 33). The caller is shown no state it could write (decision 35), and a decoder is never dropped (decision 36). An operation refuses a capability from another connection. Credentials never print their secrets: a password is `Redacted`, and the variables of a record sign-in are redacted in logs. The `./schema` entry has the codecs and validating constructors of the brands.
- **`promise`.** `SurrealClient` by decision 14. The entry imports the core by the package's name, so a rejection is an instance of the class the core exports. A compile-only fixture that reproduces how a query-builder library uses the 2.x client (sessions, `beginTransaction`, retries, connection events, live subscriptions) and shows the 3.0 form of each.
- **`engines`.** `NodeEngine.layer`, `WasmEngine.layerLocal`, `WasmEngine.layerWorker`, with pull-based streams. The worker script imports nothing from Effect.
- **`tests`.** The scripted transport and fault controls in `surrealdb/testing`. The fault tests of check 5. Every 2.x test ported or recorded. The conformance driver. The configuration that checks every lane's type tests against the source and against the built declarations. The runtime jobs of check 11. A 2.x test whose property a type now proves is recorded as replaced by that type, with the negative test that shows it.

### Phase 3: the switch. The driver, with every lane idle.

1. Every lane was merged. Checks 1 to 5 passed on the new code.
2. The 2.x code listed in `SHAPE.md` and the 2.x tests were deleted. Each temporary directory moved up one level, the temporary exports were removed, and the root entry points at the new client.
3. The versions in `SHAPE.md` were set, and the build is ESM only.
4. Every check was run, and what failed is fixed on short-lived branches.

### Phase 4: cleanup. The driver. Required before the work is called finished.

**In the code**
- No directory, export or import left from the temporary layout remains.
- No 2.x file listed for deletion in `SHAPE.md` remains, and no export that nothing uses.
- `grep -rn "TODO\|FIXME\|XXX" packages` shows only lines that name an issue.
- No skipped or focused test without a reason on the line and a row in `v3/PARITY.md`.
- No run-time test of something a type proves, and no row in `v3/TRACE.md` without its proof.
- No debug logging, commented-out code, prototype or scratch file.
- No dependency that nothing imports. `bun.lock` regenerated once with Bun 1.4.5. A lockfile made from scratch by Bun 1.4.5 re-resolves about 220 packages and moves the install to Bun's newer layout, after which the Expo bundle and the Agent Memory build fail. Fix both first. Until then the lockfile keeps its resolutions.
- The target declarations are deleted; the examples and negative cases are in `packages/tests/surrealdb/typecheck/target` and import the real package.

**In the repository**
- Every `v3-lane/*` branch is merged into `v3-effect` and deleted, locally and on the fork. Each lane's worktree is removed by the owner's tooling. Nothing is forced; a branch with unmerged commits is reported, not deleted.
- CI on the fork is green on the final commit, or each red job is listed with its cause.
- The final commit is tagged `v3-effect-reference`. The tag never moves.
- `v3/PARITY.md`, `v3/SIZE.md`, `v3/TRACE.md` and this file's ledger are final. `README.md` and `MIGRATING.md` describe 3.0 only.

**For consumers**
- Projects that install from the branch move their pin to the reference tag's commit.

The driver's last message lists each item above with its evidence, and anything left undone.

### Phase 5: decomposition. Only when the fork's owner says so.

The reference is split into pull requests against upstream `main`. Each is cut from a fresh upstream `main`, stands alone, passes upstream CI and carries its own tests. They are opened one at a time; the next is cut after the previous one merges. None is stacked on another. `AGENTS.md` and `v3/` are not part of any of them. When all have merged, the reference is closed with a table of which pull request carried what.

A first cut of the order. The first four change no public API and are worth having in 2.x on their own:

1. Value fixes in `@surrealdb/sqon`.
2. The strict wire check.
3. `@surrealdb/connection` and its tests, unused.
4. The 2.x WebSocket engine rebuilt on the machine: this fixes the replay of written calls.
5. Toolchain floors and `effect` as a peer.
6. Errors and the transport contract.
7. The WebSocket and HTTP transports.
8. The client: sessions, operations, transactions, live queries.
9. `surrealdb/schema`.
10. `surrealdb/promise`.
11. The embedded engines.
12. The switch: 2.x removed, tests and conformance driver, documentation.

Whether upstream wants steps 5 to 12 is its maintainers' decision. Nothing is opened upstream before the owner asks.

## How lanes work

- **One writer per worktree.** Each lane runs in its own git worktree, on its own branch cut from `v3-effect`. The owner's tooling creates and removes worktrees; a lane never does.
- **Starting a lane.** One writer, started in the lane's worktree, told: "Read `AGENTS.md` and `v3/GOAL.md`. You are lane `<name>`. Do `<task>`."
- **Staying current.** A lane merges `v3-effect` into its branch before it hands in. It never rebases.
- **Handing in.** The lane's gate is checks 1 and 3, `bun run v3:types`, `bun run v3:types:built`, `bun run v3:unit` and its own tests. The hand-in names the rows of `v3/TRACE.md` that the work proves; the driver updates the file. The hand-in message follows `AGENTS.md`.
- **Merging.** The driver merges a lane with a merge commit, runs checks 1 to 4, and only then pushes `v3-effect`. A lane whose merge fails a check is sent back; the driver does not fix another lane's code.
- **Conflicts.** Two lanes never own the same path. A change a lane needs elsewhere is asked for in its hand-in and made by the owning lane or the driver.
- **Reviews.** A lane runs no review round of its own: it implements, proves with types first and tests where types cannot reach, runs its gate, commits and hands in. The driver holds a review at each quarter of `v3/PARITY.md`: when the rows marked `done` or `removed` first reach 25%, 50%, 75% and 100% of all rows. Three independent reviews read the diff since the last review, each on its own. The driver verifies each finding against the code before it counts; a verified finding becomes a task for the lane that owns the path, and the review, its findings and their rulings are recorded beside the milestone in the ledger.
- **Defects of 2.x.** A lane that fixes or finds a defect of 2.2.2 adds its row to `v3/DEFECTS.md`, with its proof once it has one. `bun run v3:defects` checks that every row marked `fixed` names a proof that exists. A defect found in the new 3.0 code is not a row there: it is a task for the lane that owns the path.

## Stop and ask the owner

- A decision in `DECISIONS.md` cannot be met, or two decisions conflict.
- A check cannot be made to pass after three honest attempts.
- A new runtime dependency seems necessary.
- Anything would touch upstream, publish a package, force a push or delete unmerged work.
- The server's behaviour differs from what a decision assumes.

## Ledger

The driver updates this table and nothing else in this file.

| Check | State | Evidence |
| --- | --- | --- |
| 1 | in progress | At the fourth integration: `bun ci`, `bun run qc` (no warning), `bun run build:sqon`, `build:connection` and `build:sdk` pass; `bun run qts:unbuilt` reports no error; `bun run qts` reports none with the engines built, and the 5 baseline errors without them, seen in a clean clone. CI's Typecheck job was reproduced on `feeaa4d` from fresh clones outside the repository; the commits after it change only `v3/` and `MIGRATING.md`. The four build jobs, SDK, Agent Memory, Node and WASM, pass from their own clone, and the legs pass with only their artifacts: 7.1.0-beta with the workspace check and the native packages, 7.0.2 and 5.9.3, each with the 2.x consumers and the 3.0 declarations. The 6.0 and 5.8 legs were not run this time. `bun run build` of every package was not run as one command. No CI run: Actions is not enabled on the fork |
| 2 | in progress | `bun run v3:target` passes: the examples compile and 86 marked lines fail as marked. The examples still compile against `v3/target/surrealdb.ts`, not the built package; `typecheck/client/surface.ts` compares the target with the real declarations, and the ten negatives and twelve examples that existed only against the target also compile against the new client in `typecheck/target/` since the fourth integration (F47). The target has `startup-failed`, the wider cause of an unknown commit and live `select`, `where` and `fetch` since then |
| 3 | passes for the code that exists | `bun run v3:imports` passes, with the export list in `v3/EFFECT.md`, regenerated by the lanes with `--write`, and the list of unstable exports allowed, empty, in `v3/UNSTABLE.md`; one untagged type, `StandardSchema.StandardSchemaV1`, is admitted by its module's tag, and `v3/UNSTABLE.md` names it (F42). `bun run v3:rules` passes |
| 4 | in progress | `bun run v3:types` and `bun run v3:types:built` pass: 562 marked lines of negative type tests under `packages/tests/surrealdb/typecheck`. `v3/TRACE.md` has a row for every decision; rows marked `planned` remain. Each operation's body is checked against its declared channels by `satisfies Exactly` (`body.ts`, F05); the public overloads are still given at one boundary by 15 assertions in `Query.ts`, three of which no overload needs (N04), and `Sql.ts` asserts a server's answer after checking four fields (N15) |
| 5 | in progress | `bun run v3:unit` passes with no network: 2379 tests, `fault/` among them, with the machine's property tests, run on a fixed seed, and mutants, and the transport's fault tests under `effect/testing/TestClock` (one for each of #749 to #753, a timer longer than 2³¹ ms). Effect's live clock has its contract test, `fault/live-clock.test.ts`, which records `setTimeout` (F49). Through the whole client, `fault/client.test.ts` delivers 500 buffered live events and then the end after a kill, and `fault/fibers.test.ts` counts every fiber through Effect's fiber runtime metrics: none is left after close |
| 6 | in progress | Against SurrealDB 3.3.4 at the fourth integration, 0 failing: the 2.x suites over WebSocket 2456 pass, HTTP 2388, Node 2299, WASM 2296; `bun run v3:integration` 628 pass, on WebSocket, HTTP and both engines, two of them expected failures, judged since against the failure each mark names (N19). No other server version was run. The 2.x unit suite: 2071 pass and the 1 baseline failure, below |
| 7 | in progress | `bun run test:conformance` is a gate: against SurrealDB 3.3.4, 71 passed, 10 failed, 67 skipped over WebSocket and HTTP, and every failure is on `conformance/expected.ts` with its reason: import, not built; and the two limits the 2.x job leaves out (`deny-rpc-run-is-not-bypassed`, `query-values-survive-the-full-stack`). `transaction-is-finished-after-commit` passes since the driver keeps its transaction (F45). Each listed failure names its step, op and message, and only that failure counts as expected; the runner's report is always this run's own (N20). The driver answers `KILLED` only for a killed query (N21). The 3.0 integration job runs the conformance step on the 3.3 line, and the harness on the seven server versions of the 2.x test job The 2.x driver's run is unchanged: 91 passed, 4 failed, 53 skipped, the four failures local to this machine |
| 8 | in progress | `v3/PARITY.md` has a row for each of the 852 parts of 2.2.2, and a second row for the unbuilt form of two of them, and `bun run v3:parity` passes: 157 `todo`, 512 `done`, 185 removed, so 697 of 854 rows, 81.6 %, are done or removed, after the corrections of the second milestone review, the rulings on what it left open (decisions 9 to 11, 13, 19, 26, 30, 34, 35 and 38, each "Ruled at the second milestone review") and the verifier's report on the switch. The check also fails a `done` row of an export whose form names an export no 3.0 entry exports. Of the three groups the owner named, per-request credentials are removed by decision 30 as ruled; a limit for some calls (`Surreal.withRequestTimeout`) and a record operation's streamed forms are `todo`, to be built |
| 9 | in progress | `bun run v3:link` passed at the third integration from this checkout under Node 26.13.1 and pnpm 12.23.0: ES module and CommonJS both load, one class, one Effect, and both entries type-check under TypeScript 5.9.3 with `skipLibCheck` off. Not run at the fourth. Not run under Node 22.19, nor from the pushed branch |
| 10 | in progress | `bun run v3:size` writes `v3/SIZE.md`: gzipped, 105.8 KiB for the minimal WebSocket client, 116.2 KiB with a schema and 110.0 KiB for the Promise facade, after the remediation wave, beside 59.0, 85.0 and 59.0 KiB for 2.2.2 |
| 11 | in progress | The engines' WASM layers run in headless Chrome on macOS (`unit/engines/browser/worker.browser.ts`, 3 pass in the engines lane's fourth wave, not run at the integration), by its path: no script or CI job runs it. No suite on Node 22.19 or `workerd` |
| 12 | in progress | `MIGRATING.md` maps every 2.x function, method and option in `v3/PARITY.md` to its Effect form and its Promise form; its examples compile in `typecheck/promise/migrating.ts`. Rows marked "Not yet in 3.0" describe what is meant, not code; the clause rows of its builder table still name `surql` where the record operations now take options |
| 13 | not started | |
| 14 | not started | Waits for a content mapper that targets 3.0 |

**The first milestone review, at 25 %.** Held on `a51f8ad`; two of three reviewers finished, and both ended BLOCKED. Its 51 verified findings, the corrections of the records and the tasks by lane are the review's task file; its rulings are recorded in `v3/DECISIONS.md` under decisions 8, 11, 19, 23, 24, 26, 32 and 37, each as "Ruled at the first milestone review", and F36's wording under decision 36. Corrected at the third integration: PARITY 208 of 837 at `a51f8ad` (24.9 %, not 27.8 %), DEFECTS 31 fixed of 33 there. Closed by the fourth wave, each with its proof in `v3/TRACE.md` or `v3/DEFECTS.md`: F01 (but a `RETURN` before the end, open for the owner), F02, F03, F04, F05 (bodies checked; N04 open), F06, F07, F08 (but a conflict inside a stream), F10, F11, F13, F14, F15, F18 to F22, F26, F28 to F35, F37 to F41, F43 to F51; F24, F25, F27 and F42 before it. Open: F09 in part (N07), F12's status view, F16 (the commit's classification), F17's facade test, F23 (N03).

**The second milestone review, at 75 %.** Held on `9f9f3eb`; three reviewers, all ended BLOCKED: one on behaviour against a real engine, one on the code, one on the records. Its 26 verified findings, `N01` to `N26`, the corrections of the records and the tasks by lane are the review's task file. Its record corrections were applied at the fourth integration, row by row against the merged code, with two departures: the three groups the owner says are to be built (an identity for one request, a limit for one call, a record operation's streamed forms) are `todo`, not removed; and a removal whose decision the review says is owed is `todo` until the decision is recorded (the diagnostic events, the `error` events, the tags `s`, `d`, `r`, `u`). Fixed by the fourth wave or its merge: N10, N13, N23; N01's path holds by F02's mark, with its proof owed. Decisions owed by the driver, each settling rows of `v3/PARITY.md`: the diagnostic events' payload; the `error`, `auth` and `using` events; the server's time for a statement; the statement-at-a-time view; `LIVE_ACTIONS`; the tags `s`, `d`, `r` and `u`; an address without `/rpc`; the list forms of `relate` and `query`; `sent` over `Surreal.layer` (N18); a `RETURN` before the end of a batch.

**The remediation wave, after the switch.** Two outside reviews of `9f8c388`, the commit before the switch, both ended BLOCKED, with fourteen blocking and high findings confirmed and fifteen medium and low. Six lanes fixed them on their own branches, merged into `v3-effect` in the order contract, http, client, facade, servers, tx. All fourteen are closed, row 10 over WebSocket only; what is left is in `v3/NOT-IN-3.0-ALPHA.md`, each proof in `v3/TRACE.md`, "The remediation wave". After the merges `bun run v3:parity` reports 852 parts and 854 rows: 157 `todo`, 512 `done`, 185 removed; `bun run v3:defects` reports 41 defects of 2.2.2: 40 fixed, 1 in progress, 0 planned. Against SurrealDB 3.3.4, `bun run v3:integration` ran every test with none skipped: 714 pass, 0 fail; `test:node` 45 pass, `test:wasm` 58 pass, and the conformance gate 71 passed, 10 failed as `conformance/expected.ts` says, 67 skipped.

**The final fixes, after the wave.** `v3-lane/fix-final` and `v3-lane/fix-matrix` merged: a streamed query under the request timeout over every layer, a live registration given what its wait left of the limit, every server test on the server under test, and gates for what older servers lack; the restored variable gated before 3.0.0. On the merged tree every gate passes, and `v3:integration` ends with 0 failing on 2.2.7, 2.3.7, 3.0.0, 3.3.4, 4.0.0 and nightly (`v3/TRACE.md`, "The server matrix"). `bun run v3:parity`: 852 parts of the 2.x SDK, 854 rows: 157 todo, 512 done, 185 removed. `bun run v3:defects`: 41 defects of 2.2.2: 40 fixed, 1 in progress, 0 planned. `fetch` on a live query is refused by 4.x servers, open (`v3/NOT-IN-3.0-ALPHA.md`).

Baseline, phase 0 task 7: at `71f5356`, the first commit after the TypeScript 7.1 merge, `bun ci` and `bun run qc` pass and `bun run qts` reports 5 errors, all of them for the native packages that are not built.

Baseline of the 2.x unit suite (`cd packages/tests/surrealdb && bun test unit`): one test fails, `schema-validation.test.ts`, "args() lets valid arguments through, and sends what the schema produced". It fails on plain `main` at `00f3b28` too, so no commit of this branch broke it: it asserts the names `bind__1` and `bind__2`, which 2.2.2 takes from a counter for the whole program, so it passes alone and fails after other tests have made names. That counter is defect D26 of `v3/DEFECTS.md`, which 3.0 fixes. The suite is a gate from the integration on, and no other test of it may fail.

Defects of 2.2.2 that the port fixes are in `v3/DEFECTS.md`, checked by `bun run v3:defects`, which since the fourth integration also requires every test name a proof quotes to occur in its file (F44): 38 rows, 36 `fixed` and 2 `in progress` (D25, still reproduced through the facade by N07; D36, whose proof covers `d` only and whose tags decision 26 keeps, to be built). D37 is `fixed` since the edges lane's last wave, with a case for each part of a trace. Ids are D1 to D39; D29 was given at once to two lanes' defects and both were renumbered, so it names none. At the third integration four lanes each took D35: the value range's text keeps it, `RelatePromise#unique()`, recorded by two lanes, is D38, and the live query of a scalar value is D39.

| Phase or lane | State | Last merged commit |
| --- | --- | --- |
| Phase 0 | done on this machine, but for what the owner does: task 6 needs Actions enabled on the fork, and task 8 is the push. Task 3 was checked under Node 26.13.1, not 22.19 | |
| Phase 1 | in progress. Landed with the contracts lane, and completed by the machine lane: the machine's frame and tick inputs, a call bound to one socket, the narrowed reply error. At the second integration the driver typed `StreamingShape.stream` with `StreamChunk` and added `admit` to `TransactionCalls` | `1a58ff4` |
| `values` | merged four times: the value fixes, the strict wire check, datetime text and record id keys by the server's rules; at the third, the 2.x sqon tests ported, sqon's surface pinned, and D35; at the fourth, the proofs of D18, D19, D22 and D23 | `e0848ee` |
| `machine` | merged four times: the completed contract and `withConnection`; at the third, the whole-connection property on every format, the 2.x engine tests ported, a server suite with no client; at the fourth, a gate only the machine makes (F33), the properties on a fixed seed, and a live notification of any value (D39) | `3ba6a65` |
| `transport` | merged five times: the WebSocket and HTTP layers; at the third, the WebSocket transport on `withConnection`, 2.2.2's reconnect schedule, a call checked again when it is sent, in both transports, though no client call carries a check yet (N08), the 401 retry through the provider, a span for each RPC call; at the fourth, a caller's own sign-in kept from the provider in restore and renewal (F02, N01 proved by `unit/transport/http-renew.test.ts`), restore reports with their refusals, closing HTTP ends dispatch, `health` by `GET /health`, `shaped` over HTTP, F15, F29, F34, F35, F38. At the fifth, the shared and bounded 401 renewal (N01), a refused restore call dropped (N02), `health` under the limit (N06), the ledger's own copy of a variable (N16), `/rpc` appended (ruling 10), the call's own deadline (ruling 12), one retry of a 503 with `Retry-After` | `70471e8` |
| `client` | merged five times: `Surreal` and its layers; at the third, `queryAnswers`, `queryStream`, `queryTraced`, `gql`, `auth`, the session's state, `reset`, `revoke`, `pgsql`, `mysql`, `fork`, `supports`, `startup` and the builder clauses as options; at the fourth, each body checked against its type (F05), a failed background start fails every later call (F03), one deadline for the start and the call, the provider handed over after the client's sign-in, `delete` answers what it deleted, `liveOf` with the buffer alone. At the fifth, no row for `NONE` (N12), the SDK's own copy of a variable (N16), the deadline handed to the transport (ruling 12), a call checked again when it is written (N08), `LIVE_ACTIONS` | `cb47bcb` |
| `client-tx-live` | merged five times: both transaction shapes and live queries; at the third, the session's check on every part, live `select`, `where` and `fetch`; at the fourth, a batch that holds its own `BEGIN`, `COMMIT` or `CANCEL` refused (F01), the wait for a connection interruptible (F06), F04, F07, F08, F18, F19, F28, F39, and `UncheckedRoute` gone. At the fifth, a `RETURN` before the end of a batch refused (ruling 13), the transaction's lease checked when a call is written (N08), a conflict in a stream of the handle repeated (F08), `LiveAction` derived from `LIVE_ACTIONS` | `5c6431b` |
| `promise` | merged four times: `SurrealClient` over one `ManagedRuntime`; at the third, `connect` by address, a server suite, `MIGRATING.md`, the decoder getter fix; at the fourth, `return()` of an iterator that waits (F22), transaction options read by name (F09), F05's comments. The narrowed `liveOf` was mirrored at the merge | `1c5552f` |
| `engines` | merged four times: `NodeEngine.layer`, `WasmEngine.layerLocal` and `layerWorker`; at the third, the engine-version test, the worker's close limit, both WASM layers in headless Chrome; at the fourth, the live router bounded (F20), a worker's death latched (D34), a transaction id only from a UUID, `effect` a peer (F43), the engine options proved | `709e728` |
| `tests` | merged five times: `TestTransport`, the fault tests, the conformance driver and the harness; at the third, the conformance gate, the type-check mappings, the client fault test, 2.x integration tests ported; at the fourth, F45 to F51, a fault test that counts fibers, the scripted transport's wire check, the expression, template and `gql` ports. At the fifth, a `failing` mark judged by its failure (N19), the conformance driver's `KILLED` (N21), `v3:parity` checking exports (F44), `version` on `create` and `insert`, the harness's 30 s wait, the engines' copies of the core dropped | `9f82a43` |
| Phase 3 | not started | |
| Phase 4 | not started | |

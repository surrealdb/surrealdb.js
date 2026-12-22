# Rules for agents on this branch

This branch, `v3-effect`, ports the SurrealDB JavaScript SDK to an Effect-native 3.0. It lives on a contributor's fork. It is a proposal: SurrealDB's maintainers have not reviewed or accepted it, and nothing here is a SurrealDB release.

Read these before changing anything, in this order:

1. [`v3/GOAL.md`](v3/GOAL.md): the one goal file. It says what done means, which lane owns which paths, and what happens when the build is finished. A lane runs no review round of its own; reviews are held by the driver at each quarter of `v3/PARITY.md` (25%, 50%, 75% and 100% of its rows done or removed).
2. [`v3/DECISIONS.md`](v3/DECISIONS.md): the structural decisions. They are settled. Do not reopen one in code.
3. [`v3/TYPES.md`](v3/TYPES.md): how a property is proved. Types first, then tests.
4. [`v3/SHAPE.md`](v3/SHAPE.md): the packages, directories, entry points and errors the finished code must have.
5. [`packages/tests/surrealdb/typecheck/target/`](packages/tests/surrealdb/typecheck/target): examples of the public API that must compile against the real package, and mistakes that must not.
6. [`v3/TRACE.md`](v3/TRACE.md): what proves each decision, and where.

## Hard rules

- **Stay in your lane.** Change only the paths `v3/GOAL.md` gives your lane. If you need a change elsewhere, say so in your hand-in. Do not make it.
- **Never touch upstream.** Do not open, comment on or edit an issue or pull request in `surrealdb/surrealdb.js` or any other SurrealDB repository. Do not push to it.
- **Never publish.** No `npm publish`, no `jsr publish`, no `deploy` script.
- **Never force.** No force-push, no `git reset --hard` on a shared branch, no rebase of a pushed branch. Fix a conflict by merging. Only the fork's owner rewrites `v3-effect`.
- **Work reaches `v3-effect` by pull request.** A lane commits to its own branch and hands in; the driver opens a pull request within this fork against `v3-effect`, and the fork's owner merges it, squashed. Each alpha is one commit on `v3-effect`, on top of `main`. Nobody pushes `v3-effect` directly.
- **No new dependency without the driver.** The driver owns `package.json` dependency lists and `bun.lock`.
- **The 2.x code is gone.** The switch in phase 3 deleted it and moved the 3.0 code into the directories `v3/SHAPE.md` names. Code goes there.
- **A 2.x defect has a row.** A lane that fixes or finds a defect of 2.2.2 adds its row to [`v3/DEFECTS.md`](v3/DEFECTS.md), and marks it `fixed` only with a proof that exists. `bun run v3:defects` checks it. A defect in the new 3.0 code does not go there.
- **A decision you disagree with is a stop.** Say what you found and wait. Do not work around it.

## Code rules

- **Effect.** The client uses Effect 4.1. Use only what carries `@stability stable` in the installed source: the module, each name imported from it and each member used through it. An export that is not stable is allowed only with a complete row in [`v3/UNSTABLE.md`](v3/UNSTABLE.md): the behaviour relied on, a contract test, a fallback, and a row in `v3/TRACE.md` (decision 6). One name with no tag of its own, `StandardSchema.StandardSchemaV1`, is admitted by its stable module's tag, as `v3/UNSTABLE.md` says; no other is. Import an Effect module at the top of the file and use it by its own name, so that the check can read what you use: no dynamic import, no computed key, no passing the module around. Never import `effect/socket`, `effect/http`, `effect/rpc`, `effect/sql`, `effect/reactivity`, `effect/workers` or `effect/observability`. In the client, import each module by its own path (`effect/Data`), never the `effect` barrel, and import `effect/Schema` and `effect/Brand` as types only outside the `./schema` entry. The one exception is the dynamic import of `effect/SchemaParser` in `decoder.ts`.
- **No Effect at all** in `packages/sqon`, in `packages/connection`, or in the worker script of `packages/wasm`.
- **No thenables.** No class with a `then` method, but the facade's builder in `packages/sdk/src/promise/builder.ts`, a `Promise` by design and the one `noThenProperty` suppression. Every operation of the Effect API returns an `Effect` or a `Stream`.
- **No detached work.** Every fiber is forked into a scope. No `setTimeout`, `setInterval` or floating Promise in the client.
- **Errors are tagged values** from `v3/SHAPE.md`. Do not throw from the client. Do not read meaning out of a server message string.
- **No `any` and no type assertion** to make a type fit, except at a boundary that is commented with the reason.
- **Types before tests.** Prove a property with the first of these that can: a type that makes the mistake not compile, a negative type test, a property test of pure code, an example test, an integration test. A run-time test of something a type could prove is a design defect. `v3/TYPES.md` has the techniques and the checklist.
- **Every id, name and token is branded or sealed.** No plain `string` or `number` where `v3/DECISIONS.md` decision 29 names one. Never give a sealed id a constructor.
- **What a transport cannot do is a capability** in the requirements of the operation, provided by the transport's layer. Do not add a run-time check for it.
- **Every public operation declares its exact error union**, with an equality test, and no failure that cannot happen. Never `unknown`, `Error` or `any` in the error or requirement channel.
- **A decoder is never dropped.** Where a call has two forms, declare the form with the decoder first, and give the other `decoder?: never`. Never put an optional parameter that accepts any object in front of the options.
- **One copy of the client.** In an entry other than the core (`schema`, `promise`, `testing`), import the core by the package's name, `surrealdb`, never by a relative path, not even for a type. Do not import `@surrealdb/sqon` or `@surrealdb/connection` there: take what you need of them from the core.
- **Show the caller nothing it could write.** Never return a `SubscriptionRef` or another mutable reference to the SDK's state.
- **A new rule needs a negative type test**: a line marked `// @ts-expect-error <reason>` in your lane's directory under `packages/tests/surrealdb/typecheck`, or in `packages/tests/surrealdb/typecheck/target/`. Remove the mark once and read the compiler's message: the test must fail for the reason it names.
- **Provide a service with `Layer.succeed`, `Context.make` or `Effect.provideService(key)(value)`.** The forms `Effect.provideService(key, value)` and `Effect.provideService(effect, key, value)` accept a value wider than the service's shape.
- **Proof comes with the code.** A property with neither a type nor a test is not done. Do not skip or delete a test to pass a gate. A skipped test needs a comment with the reason and a row in the ledger. Say in your hand-in which rows of `v3/TRACE.md` your work proves.
- **Formatting and lint** are Biome's: `bun run qa` fixes, `bun run qc` checks.

## Commands

The repository is a Bun workspace. CI pins Bun 1.4.5; use that version for everything, and when you change `bun.lock`. Type-checking uses TypeScript 7.1 (`7.1.0-beta`), installed as `typescript-native`.

| Command | What it does |
| --- | --- |
| `bun ci` | Install from the lockfile |
| `bun run qc` | Biome lint and format check |
| `bun run build:sdk` then `bun run qts --project packages/tests/surrealdb/typecheck/tsconfig.json` | The type-check CI runs with TypeScript 7.1. `bunx tsc` would run the locked TypeScript 5.8, not 7.1 |
| `bun run qts` | Type-check the whole workspace with TypeScript 7.1. Unless the native packages are built, it reports TS2307 in the two demos that import the native builds, `demo/node/demo.ts` and `demo/wasm/index.ts`. Those errors hide every declaration error (TS4023, TS4094, TS2883, TS5088): TypeScript reports declaration errors only for a program with no other error. So a clean `qts` here does not mean CI's will be clean |
| `bun run qts:unbuilt` | The same check, with the same compiler, leaving out only those two files. It must report no error: then it agrees with CI's `bun run qts`, where the native packages are built |
| `bun run v3:target` | Type-check `packages/tests/surrealdb/typecheck/target`: the examples compile against the real package and every negative case fails as marked |
| `bun run v3:types` | Type-check `packages/tests/surrealdb/typecheck` against the source: the type tests of the real code. Build sqon first: the errors read its declarations |
| `bun run v3:types:built` | The same files against the built declarations. Build the packages first |
| `bun run v3:imports` | Check every `effect` import against the rules above, and the exports in use against `v3/EFFECT.md` |
| `bun run v3:rules` | Check the code rules above that a reading of the source can check. `v3/TRACE.md` says which check covers each rule |
| `bun run v3:unit` | The 3.0 tests that need no server. Build sqon, the connection machine and the SDK first: some tests bundle or read what they build |
| `bun run v3:parity` | Check that every part of the 2.2.2 SDK has a row in `v3/PARITY.md` |
| `bun run v3:defects` | Check that every defect of 2.2.2 marked `fixed` in `v3/DEFECTS.md` names a proof that exists |
| `bun run v3:size` | Write `v3/SIZE.md`: the gzipped size of three 3.0 programs, beside the 2.2.2 figures it keeps from the committed file. Build the SDK first |
| `bun run v3:link` | Install `surrealdb` from a commit into a pnpm project and import it. Needs pnpm and the network |
| `bun run build` | Build every package |
| `bun run test` | SDK tests against a local `surreal` binary |
| `bun run test:wasm`, `bun run test:node` | The same suites on the embedded engines |
| `bun run test:conformance` | SurrealDB's protocol conformance scenarios |

The tests start a real server. CI runs them against several server versions, from 2.2 to the nightly build; `.github/workflows/check.yml` lists them. Run at least the newest release locally and say which version you used.

## Commits

- One purpose per commit. Summary line of 50 characters or fewer, then a body that says what changed and why.
- Commit only files your lane owns. Never commit build output, `node_modules` or secrets.
- Keep your agent's co-author trailer on commits to this branch.

## Hand-in

When your lane's task is done, your final message gives, and nothing else:

1. The branch and the commit ids.
2. Each gate you ran and its result, with the failing output if any failed.
3. Changes you need outside your lane.
4. Anything you could not do or did not check.

Report what happened. A failing gate reported plainly is useful. A gate reported green that was not run is not.

# The unstable Effect exports allowed

Decision 6: the 3.0 code uses Effect exports tagged `@stability stable`. An export that is not tagged stable, or a module that is not, may be used only when it has a row here. `bun run v3:imports` refuses any other, and refuses a row that is not complete and true:

- **Behaviour relied on**: what the code depends on, in one sentence a reviewer can check against Effect's source.
- **Contract test**: a test under `packages/tests/surrealdb/unit` that names the export and fails if Effect changes that behaviour. It runs in `bun run v3:unit`, and CI runs it against Effect's newest release.
- **Fallback**: what the code does instead if the test fails: a stable export, or code of the SDK's own.
- The export is named in a row of `v3/TRACE.md`, and something uses it. A row for an export that is stable, or that nothing uses, is refused.

A row is added in the commit that first uses the export, with its test. A row for a module does not cover its members: each export used has a row of its own. The name is written as `v3/EFFECT.md` writes it: `Module.name`, or `Module` for a module whose own tag is not stable.

| Export | Behaviour relied on | Contract test | Fallback |
| --- | --- | --- | --- |

No unstable export is in use.

One name with no tag of its own is admitted by its module's tag, and is not an unstable export: `StandardSchema.StandardSchemaV1`, the Standard Schema interface, which Effect copies from its specification into the stable module `effect/StandardSchema` with no tag on the name. It is imported as a type only. `untaggedExceptions` in `scripts/v3-imports.ts` is the list of such names, each with its reason, and any other name without a tag of its own is refused. A change to the interface fails the type-check of the suite against the newest release, as for a stable export.

# Parity proof index

[PARITY.md](PARITY.md) describes the port of 2.2.2. [PARITY-PROOFS.tsv](PARITY-PROOFS.tsv) records one detected change per required side of every completed row. The header retains the historical audit revision [3.0.0-alpha.10](https://github.com/benpsnyder/surrealdb.js/commit/1ff743084216d1cdec496c84071b82f87e5189b9). The additional assertions and one extra citation are identified separately.

The inventory covers **675 completed rows and 173 removals**.
The 339 runtime-only, 39 type-only and 297 mixed rows require 636 runtime
and 336 type witnesses. All 972 are indexed, covering 882 distinct source
changes.

## Original alpha.10 measurement

The earlier sample reported 137 proofs and 33 strengthenings. Its full list of identities could not be reconstructed. The [earlier proof merge](https://github.com/benpsnyder/surrealdb.js/commit/1772772a87293e3a2f0b461784eacf2a5d53407e) identifies edits to 46 ledger rows. Those edits cannot establish membership in the original sample. This audit repeated the entire completed set.

| Obligation | Original detections | With additional proofs |
| --- | ---: | ---: |
| Runtime | 605 / 613 | 613 / 613 |
| Type | 313 / 321 | 321 / 321 |
| Rows with every required side | 634 / 650 | 650 / 650 |

At that measurement there were 329 runtime-only, 37 type-only and 284 mixed rows. Their 934 selected witnesses covered 872 distinct source changes. At that revision 198 rows had removal reasons in the ledger. One targeted failure is evidence for the assertion named in the index. It does not prove every clause, cited file, runtime, transport or server release.

## Correction to the inventory

The `QueryType` row was marked removed, even though the source at 2.2.2 and
alpha.10 exports the same three literals and `StatementResult.type` uses them.
Both APIs still return the kind. The corrected ledger contains 651 completed
rows and 197 removals. The additional mixed row brings the checked total to
614 runtime and 322 type witnesses, 936 in all, covering 874 distinct source
changes. The earlier table retains the counts for the original audit.

To reproduce the last two controls separately, change the `kill` arm of
`typeOf` in `StatementResult.ts` to return `"other"` and run the statement
result test. Restore the source. Add `"unknown"` to the `QueryType` union
and run `bun run v3:types`. The equality check fails with TS2322 and the
rejected assignment becomes an unused directive. Restore the original bytes
and rerun both checks.

## Alpha.11 candidate refresh

The candidate comparison found 26 changed fingerprints affecting 304
witnesses. The two `QueryType` controls were also repeated. Both the
original and restored source passed each selected check. The intermediate
change failed at the designated test or type diagnostic. The checks used
Bun 1.4.5, TypeScript 7.1.0-beta, Effect 4.2.1 and disposable local
SurrealDB 4.0.2 for the server cases.

| Witness | Repeated | Moved assertion | Carried forward | Total |
| --- | ---: | ---: | ---: | ---: |
| Runtime | 196 | 88 | 418 | 614 |
| Type | 110 | 27 | 212 | 322 |
| Both kinds combined | 306 | 115 | 630 | 936 |

The 306 repeated witnesses span 261 ledger rows and 293 distinct changes.
The other 630 kept their recorded test, diagnostic or assertion, source,
change and restoration fingerprints. Their identities and bytes were
checked against the earlier receipts without repeating those executions.
Eight previously duplicated file entries now use the existing record for
the matching content. The resulting index has 362 file records.

The refreshed source records are 12, 13, 14, 36, 41 and 60. Refreshed
proofs use records 67, 161, 180, 200, 202, 218, 222, 226, 240, 252, 258,
260, 292, 301, 335, 349, 351, 360, 364 and 366. The separate `QueryType`
checks use source 32 and proofs 241 and 370. File and change hashes are
in the TSV. This local measurement covers the changed records in the
candidate. Its header continues to identify the original audit.

## Alpha.12 candidate refresh

Changes to the SDK manifest (14), Session (30), errors (40), server cause
type proof (176) and promise iteration test (271) affected 95 ledger rows.
We repeated 40 runtime and 67 type witnesses across 105 distinct changes.
Each check passed before the change, failed at the named test or diagnostic
and passed after byte-for-byte restoration. The iteration assertion moved
from line 23 to line 25. The other 106 assertion locations stayed the same.

The recheck used Bun 1.4.5, TypeScript 7.1.0-beta and Effect 4.1.7.
The two integration checks exercised the embedded Node engine and a local
SurrealDB 4.0.2 WebSocket server. We verified the prior receipts for the
remaining 574 runtime and 255 type witnesses and carried them forward
without repeating those executions. The header retains the alpha.10 audit
revision.

A subsequent change to the transport relay test (338) prompted four more
runtime rechecks with local SurrealDB 4.0.2. The HTTP and WebSocket status,
reconnection and refused-address checks each passed before and after
restoration and detected their respective mutations. Each witness moved
down one line. Across both passes we repeated 44 runtime and 67 type
witnesses, leaving 570 runtime and 255 type witnesses carried forward.

## Alpha.13 candidate refresh

The SDK manifest version changed. The default-condition test passed with
the updated manifest, failed at `manifests.test.ts:91:51` when the Promise
entry substituted `import` for `default`, and passed after restoring the
original bytes. Only the manifest and mutation digests changed in the
ledger. The 613 other runtime witnesses and 322 type witnesses retain
their earlier mutation evidence.

## Alpha.14 candidate refresh

The batch correction and release manifest changed seven indexed files.
Each of the affected 62 runtime and 16 type checks passed before its
control, detected the controlled change at the indexed line and column,
and passed after restoration. These cover 63 row identities and 59
distinct source changes. No expected diagnostic code or assertion
location moved. The other 552 runtime and 306 type checks retain
their previous evidence. The [transaction tests](TRACE.md) also check
nested returns and read back committed state on a fresh connection.
After adding expressions and projections, the one indexed scanner
control failed again at its expected assertion and passed on restoration.

## Alpha.15 candidate refresh

The session acquisition fix and the new package version changed four files
in the index. The 79 affected entries cover 68 retained rows and 58 distinct
controlled changes. All 56 runtime checks and 23 type checks first passed,
then detected the change at the recorded assertion or diagnostic, and
passed again after the original bytes were restored. The other 857 entries
retain their earlier evidence. The [session tests](../packages/tests/surrealdb/unit/client/new-session-attach.test.ts)
also cover cancellation before reconnect and cleanup of an attachment
answered after cancellation.

## Promise facade calls

The facade's calls take 2.2.2's chain methods as their options and return a
native `Promise`, sent when the call is made. Twelve witnesses cover four
controlled changes, each made in the working tree. Each cited check passed,
failed at the recorded assertion or diagnostic under its change, and passed
again after the original bytes were restored, which their digests confirm.

- `signal` of the nine 2.2.2 builders that had it: `part` in
  `packages/sdk/src/promise/client.ts` keeps no signal, which fails "signal
  abandons the call with the signal's reason" in `unit/promise/calls.test.ts`
  at its assertion of the signal's reason. The nine rows share the one
  change, because every call passes its options through `part`.
- `RunPromise#args`, at run time: `checkedArguments` in `client.ts` sends the
  arguments without asking the schema, which fails "run's encoder sends what
  the schema gives, and refuses before sending" at its `SurrealEncodeError`
  assertion. In the types: `RunEncoder` in `packages/sdk/src/promise/types.ts`
  takes a schema of any value, which fails the `@ts-expect-error` of
  `typecheck/promise/calls.ts` for an encoder of one number with TS2578.
- `typecheck/check.ts`, the ported type checks: `signal` left out of the
  facade's `CallOptions` in `packages/sdk/src/promise/run.ts`, which refuses
  the query of its cancellation section with TS2769.

The `json` rows of the nine builders and the `then`, `catch`, `finally` and
`Symbol.toStringTag` rows of `DispatchedPromise` are removals and have no
witness: 2.2.2's JSON form is `jsonify` of the answer, and a facade call is a
native `Promise`.

Seven indexed files changed with these calls: `promise/client.ts`,
`promise/run.ts`, `promise/types.ts`, `typecheck/check.ts`,
`unit/engines/node.test.ts`, and the two tests of the facade's calls,
`unit/promise/calls.test.ts` and `typecheck/promise/calls.ts`. Their digests
were updated. The six other entries that cite them, five runtime and one
type, keep their earlier evidence; those controls were not repeated.

Four indexed files changed with the builders and the `surql` guard:
`BoundQuery.ts`, `index.ts`, `promise/client.ts` and `typecheck/check.ts`.
Their digests were updated. The 68 entries that cite them keep their
earlier evidence; those controls were not repeated.

## Promise facade forms of 2.2.2

The facade's own forms of 2.2.2 complete two rows that were removals:
`RecordResult`, the answer of a call given its record type, and `Values`,
the fields that positional data takes. Each has one type witness in
`typecheck/promise/calls.ts`, for one controlled change to
`packages/sdk/src/promise/types.ts`: `RecordResult` left without the `id` it
adds, which fails at the `givenFields` assertion with TS2344, and `Values`
made the whole record type, which refuses the partial record of
`insertedTyped` with TS2769. Each check passed, failed at that diagnostic
under its change, and passed again after the original bytes were restored,
which their digests confirm. The changes were made in the working tree.

Fifteen indexed files changed with these forms and with the direct imports
of the value package: `promise/builder.ts`, `promise/client.ts`,
`promise/types.ts`, nine modules of `packages/sqon/src`, and three tests.
Their digests were updated. The 108 entries that cite them, 69 runtime and
39 type across 86 rows, keep their earlier evidence; those controls were not
repeated. Thirty-eight assertion locations moved with the lines above them,
and each was found again by the unchanged text of its line.

## The facade's data, `insert` without a table and `run`

`RunPromise#args` was a removal and is complete with the facade's option
`encoder`; its witnesses are those of [Promise facade calls](#promise-facade-calls).

Seventeen indexed files changed with these forms: four modules of the
core, three of the facade, and ten tests. Their digests were updated. The
266 entries that cite them, 145 runtime and 121 type across 228 rows, keep
their earlier evidence; those controls were not repeated. Thirty-six
assertion locations moved with the lines above them and were found again
by the unchanged text of their lines; two whose line text occurs more than
once were found by the lines added above them.

Two more tests gained cases afterwards: `unit/promise/builder.test.ts` and
`unit/driver/manifests.test.ts`. Their digests were updated. The 24 runtime
entries across 24 rows that cite them keep their earlier evidence, and one
assertion location moved and was found again by the unchanged text of its
line.

The rule that options which write a record give a chain without its ways
of writing changed one module of the facade, `promise/types.ts`, and two
tests, `unit/promise/builder.test.ts` and `typecheck/promise/builder.ts`.
Their digests were updated. The 38 entries that cite them, 23 runtime and
15 type across 25 rows, keep their earlier evidence; those controls were
not repeated. Twenty assertion locations moved with the lines above them
and were found again by the unchanged text of their lines.

The same type test then gained the options that write the record one way
or another, chosen by a condition. Its digest was updated, and one
assertion location moved and was found again by the unchanged text of
its line.

`engineVersion()`, the Node engine's version as a string, changed one module, `packages/node/src-ts/index.ts`, and one test, `unit/engines/node.test.ts`, which gained it and the Promise client over `NodeEngine.layer`. Their digests were updated. The entries that cite them keep their earlier evidence; those controls were not repeated. One assertion location moved and was found again by the unchanged text of its line.

## Reading the index

The file uses literal tabs. The header gives the format version and historical audit revision. A `file` record gives a local number, a package-relative path and the SHA-256 of its bytes during measurement. Multiple versions of one file can appear when a proof was strengthened.

Each `proof` record has the following columns in order.

| Column | Meaning |
| --- | --- |
| 1 | Record kind, always `proof` |
| 2 | JSON tuple of section kind, original name and variant. This is the stable identity, including for an overload. |
| 3 | `runtime` or `type` |
| 4 | `original` for a proof already present, `stronger` for an added assertion, or `citation` for an additional reference to an existing test |
| 5–7 | Source file number before the change, SHA-256 of the deliberately changed bytes, and source file number after exact restoration |
| 8 | Cited proof file number |
| 9 | Assertion file number, line and column, separated by colons. The three engine entry checks use a shared suite. |
| 10 | Name of the failing test or TypeScript diagnostic code at the assertion |

Repeated source and change hashes identify a single change tested against several contracts. For example, ten request timeout rows share the equality check on the limit type. Ten inherited fetch properties share a type check on the allowed keys. The version export and its ported test share a numeric ordering check. Distinct test titles or diagnostics can also witness the same change.

## Additional evidence

The type controls add method-specific paths for DELETE, PATCH and TRACE, native date and visitor types for codecs, and duration inputs for heartbeat configuration. The runtime controls add a thrown-expression reason, a positive check for the redacted result, the add and insert payloads, the literal trace-kind list, two operands for OR, and a reader attached to an existing live query. The dynamic-provider port also cites a scripted failure that checks the returned error before any request. Some related assertions were strengthened even where a different original test already detected the change.

The Agent Memory health fixture used a disposable loopback response. The external CBOR entry was checked by changing the boolean encoding in an isolated copy of `@surrealdb/cbor` 2.0.0-alpha.4. Its two indefinite-length string cases remain a separate external issue. No external service, package release or account is required for those two controls.

## Updating the evidence

1. Pin the candidate source and dependency graph. Build the SDK. Use a clean disposable export for each control. Recover the original identities with `rowsIn` and resolve proof paths with `readCited`. Preserve the distinction between a removed part and a completed one.
2. Run the cited proof to a clean result. Change one public behavior or type in the disposable copy and repeat it. Require an assertion in the selected test or the expected diagnostic in its type proof. An unrelated compiler failure, skipped test, loader error or timeout does not count.
3. Restore the source and verify its exact bytes. Rerun the test or clean compiler cohort. Record a missed assertion separately. When strengthening a proof, repeat the same source change against the new assertion. Retain distinct row references when sharing a change.
4. Rebuild the index from those measured receipts, updating paths, hashes and coordinates. A newer release must supply a new measurement before its revision replaces the header. Run `bun run v3:parity` and the driver tests.

The default parity command checks row coverage, citations, witness kinds,
restoration references and the current bytes of each indexed file. It builds
the digest map from package sources, the SDK manifest and the installed CBOR
module independently of the index. A changed file requires a review of its
affected proofs. The command does not execute mutations or attest that a
particular compiler or runtime failed. Retain the original, failed and restored
runs when updating a witness.

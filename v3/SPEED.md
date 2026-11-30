# Speed of the strict wire check

Commit ids here that no branch holds name the history before `v3-effect` was squashed into one commit per alpha: see the History note of [`GOAL.md`](GOAL.md).

What the strict wire check of decision 26 costs a request that passes it. `v3/SIZE.md` beside this file is written by a script; this one is written by hand from the two benchmarks below, and is measured again when the codecs change.

## Method

- **Before:** `@surrealdb/sqon` at `0c670aa`, the last commit without the check. **After:** this branch after the record id key rule, with the two speed fixes in its commit (a JSON key is assigned unless it is `__proto__`, and a safe integer is taken as a record id key without being made a `bigint`).
- The source of `0c670aa` was exported with `git archive` into an untracked directory of the package and run there, so both sides ran the same benchmark file against their own codecs, with the same dependencies.
- Each benchmark ran three times on each side, alternating before and after. Each number below is the median of the three averages. Every run is listed.
- Machine: Apple M5 Pro, about 4.1 GHz, macOS. Bun 1.4.5, `mitata` 1.0.34.

The intermediate commits were measured too, to see which change costs what: the CBOR and shaped check (`5fe5eff`) and the JSON check (`82a8b5f`) cost what is in the tables, and nothing between them changed encoding speed. The record id key rule (`d2114aa`) first slowed decoding by 5%, because each key was made a `bigint` to be checked; the fast path for safe integers took that back.

## `packages/sqon/src/codec/shaped/shaped.bench.ts`

10,000 rows of 8 fields: `SELECT * FROM person` over a schemafull table. `bun run bench:shaped` in `packages/sqon`.

| Path | Before | After | Change | Runs before | Runs after |
| --- | --- | --- | --- | --- | --- |
| shaped encode, what a request costs end to end | 10.20 ms | 10.01 ms | none measurable | 10.20, 9.82, 10.34 | 10.09, 10.01, 9.85 |
| shaped, whole path (`block`) | 9.77 ms | 10.09 ms | +3% | 10.05, 9.77, 9.72 | 10.09, 10.15, 10.02 |
| shaped, columnar write | 7.15 ms | 7.13 ms | none | 7.11, 7.15, 7.40 | 7.13, 7.35, 7.13 |
| cbor encode | 24.38 ms | 25.64 ms | +5% | 25.10, 24.38, 23.52 | 25.47, 25.64, 26.72 |
| cbor.2 encode | 24.70 ms | 26.62 ms | +8% | 25.14, 24.70, 24.28 | 26.62, 26.37, 27.51 |
| shaped decode | 7.07 ms | 7.17 ms | none measurable | 7.07, 7.07, 7.06 | 7.07, 7.17, 7.23 |
| cbor decode | 10.49 ms | 10.17 ms | none measurable | 10.71, 10.21, 10.49 | 10.06, 10.29, 10.17 |

A block is checked once per column, not once per value, so the shaped codec pays nearly nothing.

## `packages/sqon/src/codec/wire.bench.ts`

The same rows with a list of two tags each, through every codec. `bun run bench:wire` in `packages/sqon`.

| Path | Before | After | Change | Runs before | Runs after |
| --- | --- | --- | --- | --- | --- |
| cbor encode | 27.45 ms | 28.86 ms | +5% | 27.3, 27.5, 27.4 | 29.3, 28.9, 28.5 |
| cbor.2 encode | 28.47 ms | 30.93 ms | +9% | 28.3, 28.9, 28.5 | 31.7, 30.9, 30.6 |
| shaped encode | 13.65 ms | 13.73 ms | none measurable | 12.9, 13.7, 13.7 | 14.2, 13.7, 13.7 |
| json encode | 9.67 ms | 10.84 ms | +12% | 9.5, 9.7, 9.7 | 10.8, 11.1, 10.7 |
| cbor decode | 12.80 ms | 12.68 ms | none measurable | 12.6, 12.8, 13.0 | 13.2, 12.7, 12.7 |
| json decode | 9.25 ms | 9.09 ms | none measurable | 9.0, 9.3, 9.4 | 9.3, 9.1, 9.0 |

## What this says

- The check costs a CBOR encode 5% to 9% and a JSON encode 12%, on rows that pass it. It is a classification of each value the encoder already visits, and a cycle check of each object and array in JSON; the path to a failure is found only after one.
- The shaped codec, which the SDK uses for long arrays of rows, pays nothing measurable.
- Decoding is unchanged: the check runs only when a value is written.
- Before the speed fixes, a JSON encode cost 23% more than before the check. Two changes, measured together, took that to 12%: a key is assigned, and only a key named `__proto__` is defined with `Object.defineProperty`; and `isWellFormed` is called on the text directly, not through `Function.prototype.call`. Which of the two weighed more was not measured.
- The measurement recorded when the CBOR check was merged, three runs a side that were not alternated, found its cost within the noise between runs. These runs, alternated on one machine, find 5% to 9%, consistent across every run.

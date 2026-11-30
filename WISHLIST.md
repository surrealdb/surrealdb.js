# Wishlist for the next major version

Changes that would be nice to have in the next major release of the `surrealdb` package. Each one
changes a default, or removes a behaviour, that a 2.x minor release cannot change without breaking
someone. They are recorded here so they are considered together when the next major is planned.

Nothing here is decided. Each entry says what to change, why, and what exists in 2.x today.

## Do not resend a written call after a reconnect

**Change:** make `reconnect.resendPending` default to `false`.

**Why:** when a WebSocket drops and reconnects, 2.x sends every call that was still waiting for an
answer again, including calls the server may already have received. A write can be applied twice,
and a single use refresh token can be spent twice, which then invalidates a healthy session
([#752](https://github.com/surrealdb/surrealdb.js/issues/752)). Failing such a call with a
`CallTerminatedError` whose `sent` is `true` lets the caller decide whether it is safe to repeat.

**Today:** opt in with `connect(url, { reconnect: { resendPending: false } })`. Calls queued while
disconnected, and never written, are still sent once the connection is back.

## Count the wait for a connection towards `requestTimeout`

**Change:** make `requestTimeoutIncludesWait` default to `true`, or fold it into what
`requestTimeout` means.

**Why:** a query made while the client is reconnecting waits for as long as reconnecting takes,
whatever its `requestTimeout`, so the option does not bound what a caller actually waits for
([#753](https://github.com/surrealdb/surrealdb.js/issues/753)).

**Today:** opt in with `connect(url, { requestTimeout, requestTimeoutIncludesWait: true })`.

## Bound the notifications a live subscription holds

**Change:** give live subscriptions a default buffer, for example `.buffer(1024, "error")`, instead
of holding every notification a slow reader has not read.

**Why:** a reader which falls behind holds an unbounded queue in memory, and nothing tells it that it
fell behind. Failing with a `LiveOverflowError` makes the loss visible.

**Today:** opt in per subscription with `db.live(table).buffer(capacity, "error")` or
`.buffer(capacity, "drop-oldest")`.

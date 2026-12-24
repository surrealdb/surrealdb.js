# How the 3.0 proposal handles the 2.x wishlist

The [upstream wishlist](https://github.com/surrealdb/surrealdb.js/blob/4f587c5d6eee7ca05d1d6a156ed3ae98229c7614/WISHLIST.md)
asks for three safer defaults. This fork already uses all three. The
[design decisions](v3/DECISIONS.md) describe the proposal for this branch.

## Reconnect without repeating a write

In 2.x, set `reconnect.resendPending` to `false` to prevent a reconnect
from applying a write twice or spending a single-use refresh token again
([#752](https://github.com/surrealdb/surrealdb.js/issues/752)).

In 3.0, a WebSocket call written before the socket drops fails with
`SurrealCallTerminatedError`. Its outcome is unknown. Calls still waiting
to be written can proceed after session restoration. See
[the transport tests](packages/tests/surrealdb/unit/transport/fault.test.ts)
and [the delivery guide](MIGRATING.md#errors).

## Include the connection wait in the request timeout

In 2.x, set `requestTimeoutIncludesWait` to `true` to bound the time spent
waiting for a connection ([#753](https://github.com/surrealdb/surrealdb.js/issues/753)).

In 3.0, the wait consumes the same deadline as the request. A
`SurrealTimeoutError` with `sent: false` means the call expired before
dispatch. [The timeout tests](packages/tests/surrealdb/unit/transport/fault.test.ts)
cover expiry on both sides of the write.

## Bound live notifications

The 2.x setting `.buffer(1024, "error")` corresponds to the 3.0 default.
A slow reader receives the buffered events before the stream fails with
`SurrealLiveClosedError` and reason `"overflow"`. For the 2.x
`"drop-oldest"` policy, pass `buffer: { capacity: 1024, strategy: "sliding" }`.

A managed query with `restart: true` emits a `GAP` after it registers
again. Use that event to refresh any data that might have changed during
the disconnect. A query attached by ID with `liveOf` never restarts.
See the [buffer tests](packages/tests/surrealdb/unit/client/live-defects.test.ts)
and [restart tests](packages/tests/surrealdb/unit/client/live-gap.test.ts).

## Recognize failures and operations

The 2.x guards recognize shared symbols across SDK copies. This branch
uses one core instance for both the Effect and Promise entries.
`isSurrealError` checks class identity. Narrow by `_tag` to handle a
specific member of `ServerFailure`. A foreign error or a look-alike
object cannot establish delivery. See the [guard tests](packages/tests/surrealdb/unit/client/errors.test.ts).

For tracing, read `db.operation.name` on the [operation span](packages/sdk/src/telemetry.ts).
The 2.x builder's `operation` field has no builder counterpart in 3.0.

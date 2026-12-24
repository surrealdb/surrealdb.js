/**
 * Type tests of streamed query frames (`packages/connection/src/streams.ts`). Nothing here runs.
 *
 * The module is imported by path until the machine's contract exports it.
 */
import type { CallId } from "../../../../connection/src/index.ts";
import {
    type Chunk,
    type FallbackCommand,
    fallback,
    type LeftStream,
    type PendingStream,
    type RunningStream,
    type StreamCommand,
    type StreamFailure,
    type StreamState,
} from "../../../../connection/src/streams.ts";

declare const id: CallId;
declare const pending: PendingStream;
declare const running: RunningStream;
declare const left: LeftStream;
declare const anyStream: StreamState;
declare const command: StreamCommand;

// ---- What is allowed.

export const allowed = {
    askedAgain: fallback(pending),
    narrowed: anyStream.phase === "pending" ? fallback(anyStream) : undefined,
    terminated: { kind: "terminated", sent: true, reason: "closed" } satisfies StreamFailure,
};

// ---- What must not compile.

/** A query that has begun is never asked for again: it may have run. */
// @ts-expect-error a running stream has received a frame, so its query may have run
fallback(running);

/** Nor one whose reader left. */
// @ts-expect-error a stream that was left is not asked for again
fallback(left);

/** Nor one whose state is not known. */
// @ts-expect-error the state must be known to be pending
fallback(anyStream);

/** A fallback is made by `fallback`, not written out. */
// @ts-expect-error an object with the fields of a fallback is not one: it has no private field
export const forgedFallback: FallbackCommand = { kind: "fallback", id, genuine: true };

/** A stream's failure always follows a written call. */
// @ts-expect-error a stream that failed was sent
export const unsent: StreamFailure = { kind: "terminated", sent: false, reason: "closed" };

/** A failed statement carries its error. */
// @ts-expect-error a failed statement says why
export const failedWithoutError: Chunk = {
    kind: "failed",
    statement: 0,
    batch: 0,
    time: undefined,
};

/** A list statement's end has no value: its rows came before. */
export const finishedWithValue: Chunk = {
    kind: "finished",
    statement: 0,
    batch: 0,
    time: undefined,
    type: undefined,
    traces: [],
    // @ts-expect-error a statement whose value is its rows ends with no value of its own
    value: 1,
};

/** A cancel names the socket it is written to. */
// @ts-expect-error a cancel names its socket's generation
export const cancelWithoutSocket: StreamCommand = {
    kind: "cancel",
    request: { method: "query_cancel" },
};

/** Only a chunk command carries a chunk. */
export const chunkOfAnEnd =
    // @ts-expect-error an end carries no chunk
    command.kind === "stream-end" ? command.chunk : undefined;

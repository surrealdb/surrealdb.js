/**
 * Cleaning up after a step that could not be interrupted half-way (decision 21): a `cancel` of a
 * transaction that will not commit, and the `KILL` of a live query whose scope has closed.
 *
 * Each is tried once, with a time limit, and a failure or a timeout is logged as a warning. It is
 * never tried again: a failed `KILL` is not kept to be handed back to a later caller, as 2.2.2
 * kept it, and nothing loops until the server answers. The work it cleans up after has already
 * ended, so there is nobody left to fail: the cleanup never fails, and its caller's own outcome
 * stands.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

/** How long a cleanup waits for the server before it gives up and logs that it did. */
export const cleanupLimit: Duration.Duration = Duration.seconds(5);

/** What is cleaned up. It names the log line, so a reader can tell which kind failed. */
export type CleanupKind = "cancel" | "kill";

/**
 * Runs `work` once, within `limit`. A failure and a timeout are each logged as a warning and
 * swallowed; a defect stays a defect. Never retried.
 *
 * A cleanup runs where nothing may interrupt it: in a finalizer, or after a step that could not
 * be interrupted half-way. There the limit could not stop a `work` that never answers, so `work`
 * alone is made interruptible, and only the limit interrupts it.
 */
export const tryOnce = <E, R>(
    kind: CleanupKind,
    work: Effect.Effect<unknown, E, R>,
    limit: Duration.Input = cleanupLimit,
): Effect.Effect<void, never, R> =>
    Effect.ignore(
        Effect.timeoutOrElse(Effect.interruptible(work), {
            duration: limit,
            orElse: () => Effect.logWarning(`surrealdb: ${kind} timed out, and is not tried again`),
        }),
        { log: "Warn", message: `surrealdb: ${kind} failed, and is not tried again` },
    );

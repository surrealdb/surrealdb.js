/**
 * Type tests of the heartbeat (`packages/connection/src/heartbeat.ts`). Nothing here runs.
 *
 * The module is imported by path until the machine's contract exports it.
 */

import {
    after,
    type Heartbeat,
    type HeartbeatCommand,
    type HeartbeatConfig,
    type HeartbeatState,
    type Instant,
    type Span,
} from "../../../../connection/src/heartbeat.ts";
import type { CallId, Generation } from "../../../../connection/src/index.ts";

declare const heartbeat: Heartbeat;
declare const now: Instant;
declare const timeout: Span;
declare const id: CallId;
declare const generation: Generation;

// ---- What is allowed.

export const allowed = {
    deadline: after(now, timeout),
    tick: heartbeat.tick(now),
    // An instant and a span are numbers, so they can be compared and printed.
    compared: now < after(now, timeout),
    waiting:
        heartbeat.state.phase === "awaiting" ? (heartbeat.state.ping satisfies CallId) : undefined,
};

// ---- What must not compile.

// @ts-expect-error a deadline is an instant plus a span, not two instants added
after(now, now);

// @ts-expect-error nor two spans
after(timeout, timeout);

// @ts-expect-error a plain number is not a point on the driver's clock
heartbeat.tick(1_000);

// @ts-expect-error a span is not an instant
heartbeat.tick(timeout);

/** A configuration is made by `heartbeatConfig`, which checks it. */
export const forgedConfig: HeartbeatConfig = {
    pings: "on",
    // @ts-expect-error a plain number is not a length of time
    interval: 0,
    timeout,
};

/** A configuration with the fields of one is still not one. */
// @ts-expect-error a configuration has a private field that only `heartbeatConfig` gives
export const copiedConfig: HeartbeatConfig = {
    pings: "off",
    interval: timeout,
    timeout,
    genuine: true,
};

/** Nothing is unanswered while idle, so there is no deadline. */
// @ts-expect-error an idle heartbeat has no deadline
export const idleWithDeadline: HeartbeatState = { phase: "idle", due: now, deadline: now };

/** A ping that was sent has its id. */
// @ts-expect-error an awaited ping is named by its call
export const awaitingWithoutId: HeartbeatState = { phase: "awaiting", deadline: now, next: now };

/** A dead socket has nothing pending. */
// @ts-expect-error a dead heartbeat has nothing due
export const deadAndDue: HeartbeatState = { phase: "dead", due: now };

/** A wake is at an instant. */
// @ts-expect-error a wake is not at a plain number
export const wakeAtNumber: HeartbeatCommand = { kind: "wake-at", at: 5 };

/** The heartbeat closes a socket for its own two reasons only. */
export const closedForShutdown: HeartbeatCommand = {
    kind: "close-socket",
    generation,
    // @ts-expect-error a shutdown is the machine's, not the heartbeat's
    reason: "shutdown",
};

// @ts-expect-error an answer names the call it answers
heartbeat.answered(7, true, now);

/** Silence the unused id in the allowed block. */
export const answered = heartbeat.answered(id, true, now);

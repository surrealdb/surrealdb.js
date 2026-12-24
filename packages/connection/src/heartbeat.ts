/**
 * The heartbeat of one socket: when a ping is due, and when a missing pong means the socket is
 * dead.
 *
 * The heartbeat keeps no clock and sets no timer. Every input carries the time it happened, and
 * every step that leaves something pending returns the one time the driver must wake it at. When
 * the socket is taken for dead it returns `close-socket`, and from then on accepts nothing.
 *
 * The rules are those of the 2.x engine (`packages/sdk/src/engine/websocket.ts:812-868`): a ping
 * is sent every interval, 30 seconds unless configured; no ping is sent while one is unanswered;
 * a ping unanswered after the pong timeout, 10 seconds unless configured, closes the socket, and
 * so does a ping the server fails; a ping from the server proves the socket is alive
 * (`websocket.ts:782-788`); an interval of zero turns pings off (`websocket.ts:866-868`).
 *
 * Two changes. The socket is closed by a command the driver applies at once, and it is not left
 * open waiting for the close handshake (#750). And a time is an `Instant` and a length of time a
 * `Span`, two types that cannot be mixed up, so a deadline cannot be computed from two instants
 * or a duration slept as if it were a time of day.
 */
import type { CallId, Generation, Request } from "./index.ts";

// ---------------------------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------------------------

/** The keys of the two kinds of time. Declared here and never exported. */
declare const instantKey: unique symbol;
declare const spanKey: unique symbol;

/** A point in time, in milliseconds on the driver's clock. */
export type Instant = number & { readonly [instantKey]: true };
/** A length of time in milliseconds. Never negative. */
export type Span = number & { readonly [spanKey]: true };

/** A point in time, or nothing when the number is not a finite one. */
export const instantOf = (milliseconds: number): Instant | undefined =>
    // type assertion: the one place a number becomes an `Instant`, once it is known to be finite.
    Number.isFinite(milliseconds) ? (milliseconds as Instant) : undefined;

/** A length of time, or nothing when the number is not a finite one of zero or more. */
export const spanOf = (milliseconds: number): Span | undefined =>
    // type assertion: the one place a number becomes a `Span`, once it is known to be one.
    Number.isFinite(milliseconds) && milliseconds >= 0 ? (milliseconds as Span) : undefined;

/** The instant a span after another. */
export const after = (at: Instant, by: Span): Instant =>
    // type assertion: an instant and a span add to an instant.
    (at + by) as Instant;

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

/** The interval between pings when none is configured (`websocket.ts:51`). */
export const DEFAULT_PING_INTERVAL = 30_000;
/** How long a ping waits for its answer when nothing is configured (`websocket.ts:52`). */
export const DEFAULT_PONG_TIMEOUT = 10_000;

/**
 * Pings every `interval`, each answered within `timeout`; or no pings at all. Made only by
 * `heartbeatConfig`, which checks it: both lengths are positive when pings are on.
 */
class ConfigRecord {
    readonly #made = true;
    readonly pings: "on" | "off";
    readonly interval: Span;
    readonly timeout: Span;

    constructor(interval: Span, timeout: Span) {
        this.pings = interval === 0 ? "off" : "on";
        this.interval = interval;
        this.timeout = timeout;
        Object.freeze(this);
    }

    /** True for every configuration `heartbeatConfig` made. It reads a private field. */
    get genuine(): boolean {
        return this.#made;
    }
}
export type HeartbeatConfig = ConfigRecord;

/**
 * The configuration of a heartbeat from the client's options, in milliseconds, with the 2.x
 * defaults. An interval of zero turns pings off. Anything that is not a finite length of time,
 * and an interval or a timeout that is negative, gives nothing: the client refuses the options.
 * A timeout of zero is refused too, since no answer could ever be in time.
 */
export const heartbeatConfig = (
    interval: number = DEFAULT_PING_INTERVAL,
    timeout: number = DEFAULT_PONG_TIMEOUT,
): HeartbeatConfig | undefined => {
    const every = spanOf(interval);
    const within = spanOf(timeout);
    if (every === undefined || within === undefined || within === 0) return undefined;
    return new ConfigRecord(every, within);
};

/** The configuration of 2.x when nothing is configured: a ping every 30 seconds, 10 to answer. */
export const defaultHeartbeat = (): HeartbeatConfig =>
    // type assertion: the two defaults are finite and positive, so each is a `Span`.
    new ConfigRecord(DEFAULT_PING_INTERVAL as Span, DEFAULT_PONG_TIMEOUT as Span);

// ---------------------------------------------------------------------------------------------
// Commands and steps
// ---------------------------------------------------------------------------------------------

/** The request a ping sends (`websocket.ts:848`). */
export const PING: Request = Object.freeze({ method: "ping" });

/**
 * What the driver does, in order, in the same turn.
 *
 * - `ping`: register this ping as a call of this socket, write it, and say `sent` with its id.
 * - `wake-at`: call `tick` at this instant. It replaces any earlier wake: there is one at a time.
 * - `close-socket`: this socket is dead. Close it now, without waiting for its close handshake.
 */
export type HeartbeatCommand<Owner = unknown> =
    | { readonly kind: "ping"; readonly generation: Generation<Owner>; readonly request: Request }
    | { readonly kind: "wake-at"; readonly at: Instant }
    | {
          readonly kind: "close-socket";
          readonly generation: Generation<Owner>;
          readonly reason: "pong-timeout" | "ping-failed";
      };

/** Why an input changed nothing. */
export type HeartbeatIgnored =
    /** Pings are off. */
    | "off"
    /** The socket was taken for dead. */
    | "dead"
    /** No ping is being sent: `sent` came with none asked for. */
    | "no-ping"
    /** The answer is not to the ping that is waiting. */
    | "other-call";

export type HeartbeatStep<Owner = unknown> =
    | { readonly accepted: true; readonly commands: ReadonlyArray<HeartbeatCommand<Owner>> }
    | { readonly accepted: false; readonly ignored: HeartbeatIgnored };

/**
 * The state of a heartbeat. Each phase holds only what it has: a deadline only while a ping is
 * unanswered, the id of a ping only once it was sent.
 */
export type HeartbeatState<Owner = unknown> =
    | { readonly phase: "off" }
    /** Nothing is unanswered. The next ping is due at `due`. */
    | { readonly phase: "idle"; readonly due: Instant }
    /** A ping was asked for and its id is not known yet. */
    | { readonly phase: "asking"; readonly deadline: Instant; readonly next: Instant }
    /** The ping `ping` is unanswered until `deadline`. The one after it is due at `next`. */
    | {
          readonly phase: "awaiting";
          readonly ping: CallId<Owner>;
          readonly deadline: Instant;
          readonly next: Instant;
      }
    | { readonly phase: "dead" };

export interface Heartbeat<Owner = unknown> {
    readonly state: HeartbeatState<Owner>;
    /** The driver woke at `now`, as asked or not. */
    tick(now: Instant): HeartbeatStep<Owner>;
    /** The ping that was asked for was written, as the call `id`. */
    sent(id: CallId<Owner>, now: Instant): HeartbeatStep<Owner>;
    /** A call of this socket was answered. Only the ping's answer counts. */
    answered(id: CallId<Owner>, ok: boolean, now: Instant): HeartbeatStep<Owner>;
    /** The server pinged this socket, which proves it alive. */
    alive(now: Instant): HeartbeatStep<Owner>;
}

export interface HeartbeatOptions<Owner = unknown> {
    readonly generation: Generation<Owner>;
    readonly config: HeartbeatConfig;
    /** When the socket opened. The first ping is due an interval later. */
    readonly now: Instant;
}

// ---------------------------------------------------------------------------------------------
// The heartbeat
// ---------------------------------------------------------------------------------------------

/**
 * The first instant on the cadence `from`, `from + interval`, ... that is after `now`. A ping
 * that was skipped while another was unanswered is not made up for: 2.x pings on a fixed
 * interval and skips a beat that comes while one is unanswered (`websocket.ts:833-836`).
 */
const nextBeat = (from: Instant, interval: Span, now: Instant): Instant => {
    if (from > now) return from;
    const beats = Math.floor((now - from) / interval) + 1;
    // type assertion: a whole number of intervals after an instant is an instant.
    return (from + beats * interval) as Instant;
};

/** Makes the heartbeat of one socket, and the commands of its start. */
export const openHeartbeat = <Owner = unknown>({
    generation,
    config,
    now,
}: HeartbeatOptions<Owner>): {
    readonly heartbeat: Heartbeat<Owner>;
    readonly commands: ReadonlyArray<HeartbeatCommand<Owner>>;
} => {
    if (config.pings === "off") {
        const off: HeartbeatState<Owner> = { phase: "off" };
        const ignoredOff: HeartbeatStep<Owner> = { accepted: false, ignored: "off" };
        return {
            heartbeat: {
                state: off,
                tick: () => ignoredOff,
                sent: () => ignoredOff,
                answered: () => ignoredOff,
                alive: () => ignoredOff,
            },
            commands: [],
        };
    }
    const { interval, timeout } = config;
    let state: HeartbeatState<Owner> = { phase: "idle", due: after(now, interval) };

    const ignored = (why: HeartbeatIgnored): HeartbeatStep<Owner> => ({
        accepted: false,
        ignored: why,
    });
    const wake = (at: Instant): HeartbeatCommand<Owner> => ({ kind: "wake-at", at });
    const accepted = (commands: ReadonlyArray<HeartbeatCommand<Owner>>): HeartbeatStep<Owner> => ({
        accepted: true,
        commands,
    });
    const idle = (next: Instant, at: Instant): HeartbeatStep<Owner> => {
        const due = nextBeat(next, interval, at);
        state = { phase: "idle", due };
        return accepted([wake(due)]);
    };
    const dead = (reason: "pong-timeout" | "ping-failed"): HeartbeatStep<Owner> => {
        state = { phase: "dead" };
        return accepted([{ kind: "close-socket", generation, reason }]);
    };

    const tick = (at: Instant): HeartbeatStep<Owner> => {
        switch (state.phase) {
            case "idle": {
                if (at < state.due) return accepted([wake(state.due)]);
                const deadline = after(at, timeout);
                state = { phase: "asking", deadline, next: nextBeat(state.due, interval, at) };
                return accepted([{ kind: "ping", generation, request: PING }, wake(deadline)]);
            }
            case "asking":
            case "awaiting":
                // No answer in time: the socket is taken for dead (`websocket.ts:838-846`).
                return at < state.deadline
                    ? accepted([wake(state.deadline)])
                    : dead("pong-timeout");
            case "off":
            case "dead":
                return ignored(state.phase);
        }
    };

    const sent = (id: CallId<Owner>, at: Instant): HeartbeatStep<Owner> => {
        switch (state.phase) {
            case "asking":
                if (at >= state.deadline) return dead("pong-timeout");
                state = { phase: "awaiting", ping: id, deadline: state.deadline, next: state.next };
                return accepted([wake(state.deadline)]);
            case "idle":
            case "awaiting":
                return ignored("no-ping");
            case "off":
            case "dead":
                return ignored(state.phase);
        }
    };

    const answered = (id: CallId<Owner>, ok: boolean, at: Instant): HeartbeatStep<Owner> => {
        switch (state.phase) {
            case "awaiting":
                if (id !== state.ping) return ignored("other-call");
                // A ping the server failed closes the socket (`websocket.ts:852-862`). One
                // answered after its deadline still counts if the deadline was not yet acted on:
                // the socket answered.
                return ok ? idle(state.next, at) : dead("ping-failed");
            case "idle":
            case "asking":
                return ignored("other-call");
            case "off":
            case "dead":
                return ignored(state.phase);
        }
    };

    const alive = (at: Instant): HeartbeatStep<Owner> => {
        switch (state.phase) {
            case "idle":
                return accepted([wake(state.due)]);
            case "asking":
            case "awaiting":
                // The server's own ping proves the socket alive, so the ping that is waiting no
                // longer has a deadline; its answer, when it comes, is not needed.
                return idle(state.next, at);
            case "off":
            case "dead":
                return ignored(state.phase);
        }
    };

    return {
        heartbeat: {
            get state() {
                return state;
            },
            tick,
            sent,
            answered,
            alive,
        },
        commands: [wake(after(now, interval))],
    };
};

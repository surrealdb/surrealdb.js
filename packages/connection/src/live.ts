/**
 * Live notifications: routed by the id of their query, staged until that id is known, buffered
 * for each reader within a bound, and delivered before the end is reported (decision 13).
 *
 * One router is made for each socket, beside its wire (`frames.ts`). A live query belongs to the
 * socket that registered it, so when the socket ends every reader of it is told `disconnected`
 * once it has pulled what was buffered, and the notifications staged for ids nobody read are
 * dropped (`packages/sdk/src/engine/websocket.ts:202-205`).
 *
 * The router does no I/O. It returns `live-ready` when a reader has something to pull, and the
 * reader pulls. So a reader is woken once for any number of notifications, and the bound is on
 * what the router holds, not on a queue somewhere else.
 *
 * What the types carry:
 *
 * - A pull gives events, or the end, or nothing: never the end while events wait. The end is in
 *   the state only beside the events still to deliver, and `pull` gives those first.
 * - A buffer has a bound that is a positive whole number: a policy is made by `bufferPolicy`,
 *   which refuses any other, and its type refuses a literal that is not one.
 * - A batch of events is never empty.
 *
 * What a type cannot carry, and the property tests: nothing is lost silently. An event that a
 * bound drops is counted for the reader of its id, and so is every event of an id that staging
 * forgot, when that id's reader comes.
 */
import type { LiveNotification } from "./frames.ts";
import type { LiveQueryId } from "./index.ts";

// ---------------------------------------------------------------------------------------------
// Policies
// ---------------------------------------------------------------------------------------------

/**
 * What a full buffer does with one more event.
 *
 * - `fail`: the stream ends with `overflow` after what was buffered. Nothing is lost silently.
 * - `sliding`: the oldest event is dropped.
 * - `dropping`: the new event is dropped.
 */
export const overflows = ["fail", "sliding", "dropping"] as const;
export type Overflow = (typeof overflows)[number];

/** The bound a buffer has unless the caller chooses another (decision 13). */
export const DEFAULT_CAPACITY = 1024;

/**
 * A literal that is a positive whole number, or `never`. A number whose value is not known at
 * compile time passes, and `bufferPolicy` checks it when it runs.
 */
export type PositiveInteger<N extends number> = number extends N
    ? number
    : `${N}` extends
            | `-${string}`
            | `${string}.${string}`
            | `${string}e${string}`
            | "0"
            | "NaN"
            | "Infinity"
      ? never
      : N;

/** The bound of a buffer and what it does when full. Made only by `bufferPolicy`. */
class PolicyRecord<O extends Overflow = Overflow> {
    readonly #made = true;
    readonly capacity: number;
    readonly overflow: O;

    constructor(capacity: number, overflow: O) {
        this.capacity = capacity;
        this.overflow = overflow;
        Object.freeze(this);
    }

    /** True for every policy `bufferPolicy` made. It reads a private field. */
    get genuine(): boolean {
        return this.#made;
    }
}
export type BufferPolicy<O extends Overflow = Overflow> = PolicyRecord<O>;

/** A policy, or nothing when the capacity is not a positive safe integer. */
export const bufferPolicy = <const N extends number, const O extends Overflow>(
    capacity: PositiveInteger<N>,
    overflow: O,
): BufferPolicy<O> | undefined =>
    Number.isSafeInteger(capacity) && capacity > 0
        ? new PolicyRecord(capacity, overflow)
        : undefined;

/** The policy of decision 13: 1,024 events, and the stream fails when full. */
export const defaultPolicy = (): BufferPolicy<"fail"> => new PolicyRecord(DEFAULT_CAPACITY, "fail");

/** The bound of what is staged by default: 1,024 events, the oldest dropped first. */
export const defaultStaging = (): BufferPolicy<"sliding"> =>
    new PolicyRecord(DEFAULT_CAPACITY, "sliding");

// ---------------------------------------------------------------------------------------------
// Events, pulls and commands
// ---------------------------------------------------------------------------------------------

/** A change to a record that a live query watches. */
export type LiveEvent = Exclude<LiveNotification, { readonly action: "KILLED" }>;

/**
 * Why a live query's stream ended.
 *
 * - `killed`: the server said the query was killed.
 * - `disconnected`: its socket ended.
 * - `overflow`: the buffer was full under the `fail` policy.
 */
export type LiveEnd = "killed" | "disconnected" | "overflow";

/** One or more of a type. */
export type NonEmpty<A> = readonly [A, ...ReadonlyArray<A>];

/** What a reader gets when it pulls. */
export type Pull =
    /** Every event buffered, in the order the server sent them, and how many were dropped first. */
    | { readonly kind: "events"; readonly events: NonEmpty<LiveEvent>; readonly dropped: number }
    /** The stream is over. Nothing was buffered; nothing follows, and the reader is forgotten. */
    | { readonly kind: "end"; readonly reason: LiveEnd; readonly dropped: number }
    /**
     * No event yet: wait for `live-ready`. `dropped` counts what was dropped since the last pull
     * all the same, which happens when staging lost events of a reader that has none left.
     */
    | { readonly kind: "empty"; readonly dropped: number }
    /** No reader of this id. */
    | { readonly kind: "unknown" };

/** The reader of this id has something to pull. Sent once until it pulls. */
export interface LiveReady {
    readonly kind: "live-ready";
    readonly id: LiveQueryId;
}

/** Why an input changed nothing. */
export type LiveIgnored =
    /** The socket of this router ended. */
    | "ended"
    /** This id has a reader already. */
    | "subscribed"
    /** No reader of this id. */
    | "unknown-reader"
    /** The reader of this id left, and its notifications are discarded until its query ends. */
    | "left"
    /** The query of this id has ended, and its reader is told after what is buffered. */
    | "over";

export type LiveStep =
    | { readonly accepted: true; readonly commands: ReadonlyArray<LiveReady> }
    | { readonly accepted: false; readonly ignored: LiveIgnored };

export interface LiveRouter {
    /**
     * A reader for the query of this id. What was staged for it is buffered first, under the
     * reader's policy.
     */
    subscribe(id: LiveQueryId, policy: BufferPolicy): LiveStep;
    /** A notification the wire read. */
    deliver(notification: LiveNotification): LiveStep;
    /** What the reader of this id has to take. */
    pull(id: LiveQueryId): Pull;
    /**
     * The reader left. What it had buffered is dropped, and what comes for its id is discarded
     * until the query ends or the socket does. A reader may leave after the socket ended too, and
     * is forgotten. Killing the query on the server is the client's.
     */
    leave(id: LiveQueryId): LiveStep;
    /** The socket ended. Every reader is told `disconnected` after what it has buffered. */
    end(): LiveStep;
    /** The socket ended and every reader has pulled its end or left: nothing is held. */
    readonly idle: boolean;
}

export interface LiveOptions {
    /**
     * The bound of what is staged, for every id together, while their ids are not known. When it
     * is full the oldest staged notification is dropped (`sliding`) or the new one (`dropping`),
     * and the reader of its id is told when it comes. Staging cannot fail a stream that has no
     * reader yet, so `fail` is not a staging policy.
     *
     * The same bound holds the number of ids staged. When it is full the id staged longest is
     * forgotten, and what it held is counted as lost, so its reader is told when it comes. The
     * count of each forgotten id is kept within the same bound again: a reader that comes after
     * that many other ids were forgotten in turn is the one that is not told.
     */
    readonly staging?: BufferPolicy<"sliding" | "dropping">;
}

// ---------------------------------------------------------------------------------------------
// The router
// ---------------------------------------------------------------------------------------------

/** A reader. `ending` holds why it ends, beside the events still to deliver. */
interface Reader {
    readonly policy: BufferPolicy;
    readonly buffer: Array<LiveEvent>;
    dropped: number;
    ending: LiveEnd | undefined;
    /** `live-ready` was sent and the reader has not pulled since. */
    signalled: boolean;
}

/** What was staged for one id. */
interface Staged {
    readonly events: Array<LiveEvent>;
    dropped: number;
    killed: boolean;
}

/** What is left of an id that staging forgot: how many of its events were lost, and its end. */
interface Lost {
    readonly dropped: number;
    readonly killed: boolean;
}

/** Makes the live router of one socket. */
export const openLive = (options: LiveOptions = {}): LiveRouter => {
    const staging = options.staging ?? defaultStaging();
    const readers = new Map<LiveQueryId, Reader>();
    const staged = new Map<LiveQueryId, Staged>();
    /** Ids that staging forgot, oldest first, with what each lost. Bounded like staging. */
    const lost = new Map<LiveQueryId, Lost>();
    /** The id of every staged event, oldest first: one entry for each event `staged` holds. */
    const order: Array<LiveQueryId> = [];
    const left = new Set<LiveQueryId>();
    let ended = false;

    const ignored = (why: LiveIgnored): LiveStep => ({ accepted: false, ignored: why });
    const accepted = (commands: ReadonlyArray<LiveReady>): LiveStep => ({
        accepted: true,
        commands,
    });

    /** `live-ready`, once until the reader pulls. */
    const ready = (id: LiveQueryId, reader: Reader): ReadonlyArray<LiveReady> => {
        if (reader.signalled) return [];
        reader.signalled = true;
        return [{ kind: "live-ready", id }];
    };

    /** One event into a reader's buffer, under its policy. */
    const push = (reader: Reader, event: LiveEvent): void => {
        if (reader.ending !== undefined) return;
        if (reader.buffer.length < reader.policy.capacity) {
            reader.buffer.push(event);
            return;
        }
        switch (reader.policy.overflow) {
            case "fail":
                reader.ending = "overflow";
                return;
            case "sliding":
                reader.buffer.shift();
                reader.buffer.push(event);
                reader.dropped += 1;
                return;
            case "dropping":
                reader.dropped += 1;
                return;
        }
    };

    /** Takes the oldest staged event out, to keep within the staging bound. */
    const evictOldest = (): void => {
        const id = order.shift();
        const entry = id === undefined ? undefined : staged.get(id);
        if (entry === undefined) return;
        entry.events.shift();
        entry.dropped += 1;
    };

    /** Forgets what was staged for an id, its events' places in `order` with them. */
    const unstage = (id: LiveQueryId): Staged | undefined => {
        const entry = staged.get(id);
        if (entry === undefined) return undefined;
        staged.delete(id);
        let kept = 0;
        for (const each of order) if (each !== id) order[kept++] = each;
        order.length = kept;
        return entry;
    };

    /**
     * Forgets the id staged longest, to keep the ids staged within the bound, and keeps the count
     * of what it held, so that its reader is told of the loss when it comes.
     */
    const forgetOldest = (): void => {
        const oldest = staged.keys().next();
        if (oldest.done === true) return;
        const entry = unstage(oldest.value);
        if (entry === undefined) return;
        lost.set(oldest.value, {
            dropped: entry.dropped + entry.events.length,
            killed: entry.killed,
        });
        // The counts are bounded too: the one kept longest goes first.
        if (lost.size > staging.capacity) {
            const first = lost.keys().next();
            if (first.done !== true) lost.delete(first.value);
        }
    };

    /** What an id lost before, taken out of `lost`: nothing, for an id never forgotten. */
    const takeLost = (id: LiveQueryId): Lost => {
        const before = lost.get(id);
        lost.delete(id);
        return before ?? { dropped: 0, killed: false };
    };

    const stage = (notification: LiveNotification): void => {
        const id = notification.queryId;
        let entry = staged.get(id);
        if (entry === undefined) {
            // The ids staged are bounded too, so ids that no reader ever comes for cannot grow
            // without end.
            if (staged.size >= staging.capacity) forgetOldest();
            // An id forgotten before starts from what it lost then.
            const before = takeLost(id);
            entry = { events: [], dropped: before.dropped, killed: before.killed };
            staged.set(id, entry);
        }
        if (entry.killed) return;
        if (notification.action === "KILLED") {
            entry.killed = true;
            return;
        }
        if (order.length >= staging.capacity) {
            if (staging.overflow === "dropping") {
                entry.dropped += 1;
                return;
            }
            evictOldest();
        }
        entry.events.push(notification);
        order.push(id);
    };

    const subscribe = (id: LiveQueryId, policy: BufferPolicy): LiveStep => {
        if (ended) return ignored("ended");
        if (readers.has(id)) return ignored("subscribed");
        left.delete(id);
        const reader: Reader = {
            policy,
            buffer: [],
            dropped: 0,
            ending: undefined,
            signalled: false,
        };
        readers.set(id, reader);
        const before = takeLost(id);
        const entry = unstage(id) ?? { events: [], dropped: before.dropped, killed: before.killed };
        if (entry.events.length === 0 && entry.dropped === 0 && !entry.killed) return accepted([]);
        // What staging dropped is lost to this reader as if its own buffer had dropped it, so
        // under `fail` the reader is told, after what was kept.
        if (entry.dropped > 0) {
            if (policy.overflow === "fail") {
                for (const event of entry.events.slice(0, policy.capacity))
                    reader.buffer.push(event);
                reader.ending = "overflow";
                return accepted(ready(id, reader));
            }
            reader.dropped += entry.dropped;
        }
        for (const event of entry.events) push(reader, event);
        if (entry.killed && reader.ending === undefined) reader.ending = "killed";
        // A reader is woken for a loss too, so it hears of one even when nothing else came.
        return reader.buffer.length > 0 || reader.ending !== undefined || reader.dropped > 0
            ? accepted(ready(id, reader))
            : accepted([]);
    };

    const deliver = (notification: LiveNotification): LiveStep => {
        if (ended) return ignored("ended");
        const id = notification.queryId;
        if (left.has(id)) {
            if (notification.action === "KILLED") left.delete(id);
            return ignored("left");
        }
        const reader = readers.get(id);
        if (reader === undefined) {
            stage(notification);
            return accepted([]);
        }
        if (reader.ending !== undefined) return ignored("over");
        if (notification.action === "KILLED") reader.ending = "killed";
        else push(reader, notification);
        return accepted(ready(id, reader));
    };

    const pull = (id: LiveQueryId): Pull => {
        const reader = readers.get(id);
        if (reader === undefined) return { kind: "unknown" };
        reader.signalled = false;
        const [first, ...rest] = reader.buffer;
        if (first !== undefined) {
            reader.buffer.length = 0;
            const dropped = reader.dropped;
            reader.dropped = 0;
            return { kind: "events", events: [first, ...rest], dropped };
        }
        if (reader.ending !== undefined) {
            readers.delete(id);
            return { kind: "end", reason: reader.ending, dropped: reader.dropped };
        }
        const dropped = reader.dropped;
        reader.dropped = 0;
        return { kind: "empty", dropped };
    };

    const leave = (id: LiveQueryId): LiveStep => {
        const reader = readers.get(id);
        if (reader === undefined) return ignored(ended ? "ended" : "unknown-reader");
        // A reader may leave after its socket ended, before it pulled its end: it is forgotten
        // all the same, so that the router of an ended socket is not held for it.
        readers.delete(id);
        // A query that ended, or whose socket did, has nothing more coming to discard.
        if (!ended && reader.ending !== "killed") left.add(id);
        return accepted([]);
    };

    const end = (): LiveStep => {
        if (ended) return ignored("ended");
        ended = true;
        const commands: Array<LiveReady> = [];
        for (const [id, reader] of readers) {
            if (reader.ending === undefined) reader.ending = "disconnected";
            for (const command of ready(id, reader)) commands.push(command);
        }
        staged.clear();
        lost.clear();
        order.length = 0;
        left.clear();
        return accepted(commands);
    };

    return {
        subscribe,
        deliver,
        pull,
        leave,
        end,
        get idle() {
            return ended && readers.size === 0;
        },
    };
};

/**
 * Live queries (decisions 13 and 21): `live` builds the `LIVE SELECT` and registers it, `liveOf`
 * attaches to a query that already exists.
 *
 * The session is the `client` lane's. It gains both from `liveOn`, given the transport its calls
 * go to and the session they run in, so the rules of a live query live in one place.
 *
 * What a live query does, in order:
 *
 * - **Registered before its stream exists.** `live` answers once the server has answered the
 *   `LIVE SELECT`, so a write made after it is seen. Registration cannot be interrupted half-way:
 *   a caller interrupted meanwhile has the query killed when the answer comes.
 * - **Buffered from that moment.** A fiber of the caller's scope reads the transport's
 *   notifications for the query into a buffer of its own, whether or not the events are read
 *   yet, so nothing waits on the reader. The buffer holds 1,024 events unless the caller chooses
 *   otherwise. When it is full, `fail` (the default) ends the stream with `overflow` after what it
 *   holds, `sliding` drops the oldest and `dropping` the newest.
 * - **Every reader is given every event.** Each run of `events` has a buffer of its own, of that
 *   size and under that rule, as each iterator of 2.2.2 had: the first is given what came before
 *   anyone read, a later one what comes from when it began. A reader that stops holds nothing.
 *   Under `fail`, the buffer of any reader that is full ends the query for all of them.
 * - **Ended after what is buffered.** However the query ends, killed by the server, lost with its
 *   connection, overflowed or its scope closed, the events already buffered are delivered first,
 *   then the stream fails with `SurrealLiveClosedError`.
 * - **Restarted with a gap.** Without `restart`, the end of the connection ends the stream with
 *   `disconnected`. With it, the query is registered again, its id changes, and a `GAP` event
 *   marks the events that were lost in between. If the new registration fails, the stream ends
 *   with `restart-failed`. `liveOf` is never restarted: the query was registered by someone else.
 *   The `GAP` is in no buffer, so no buffer can drop it: each reader gives it before the first
 *   event of the new registration.
 * - **Killed from the scope.** Leaving the scope sends `KILL` for the query's current id, once,
 *   with a time limit, and a failure is logged (`cleanup.ts`). A query the server already ended,
 *   or that ended with its connection, is not killed.
 */
import { escapeIdent, RecordId, type Table, Uuid } from "@surrealdb/sqon";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { readAnswers, single } from "./answers.ts";
import { BoundQuery, render, surql } from "./BoundQuery.ts";
import { LiveQueryId } from "./Brand.ts";
import * as Capability from "./Capability.ts";
import { tryBounded } from "./cleanup.ts";
import { type AnyDecoder, type Decode, load } from "./decoder.ts";
import {
    type CallFailure,
    isTransactionConflict,
    type SurrealDecodeError,
    SurrealEncodeError,
    SurrealLiveClosedError,
    SurrealProtocolError,
    SurrealUsageError,
} from "./errors.ts";
import type { LiveAction } from "./LiveActions.ts";
import type {
    Decoded,
    DecoderServices,
    NoIndexSignature,
    WithDecoder,
    WithoutDecoder,
} from "./Query.ts";
import { limitOf } from "./RequestTimeout.ts";
import type { Session } from "./Session.ts";
import { admittedWithin, type SessionRoute, untilConnected } from "./Transaction.ts";
import { annotate, operation } from "./telemetry.ts";
import type { Call, LiveNotification, Subscribable } from "./transport/Transport.ts";

export type LiveEvent<A> =
    | {
          readonly action: Exclude<LiveAction, "GAP">;
          readonly id: RecordId;
          readonly value: A;
      }
    /** Only with `restart`: the query was registered again. Events in between are lost. */
    | { readonly action: "GAP" };

export type { LiveAction };

/** What `live` watches: every record of a table, or one record. */
export type LiveResource = Table | RecordId;

/** One or more names of fields. Free text, which the server checks (decision 29). */
export type LiveFieldNames = readonly [string, ...ReadonlyArray<string>];

/**
 * What the value of each event holds, when not the whole record: the named fields, the value of
 * one field, or with `"diff"` the JSON patches that the change made. One of them, or none.
 */
export type LiveSelection =
    | "diff"
    | { readonly fields: LiveFieldNames; readonly value?: never }
    | { readonly value: string; readonly fields?: never };

/**
 * What `live` builds into its `LIVE SELECT`, beside what it watches. Each value is a binding,
 * never text, but for the paths of `fetch`, each written as escaped identifiers. `liveOf` takes
 * none of these: the query it attaches to was built by someone else.
 */
export interface LiveQueryFields {
    /** What each event's value holds. Default: the whole record. */
    readonly select?: LiveSelection;
    /**
     * Only changes to records for which this holds, as `expr` or `surql` makes it. A record
     * that `live` watches by its id is watched only while this holds too.
     */
    readonly where?: BoundQuery;
    /**
     * The record links to fetch into each event's value: each a field path, its parts separated
     * by `.`, such as `friend` or `friend.owner`.
     */
    readonly fetch?: LiveFieldNames;
}

/** The fields of the options of a live query, which the form with a decoder adds it to. */
export interface LiveFields extends LiveQueryFields {
    readonly buffer?: {
        /** How many undelivered events to hold. Default 1,024. */
        readonly capacity: number;
        /** What to do when the buffer is full. Default `fail`. */
        readonly strategy: "fail" | "sliding" | "dropping";
    };
    /** After a reconnect: fail the stream (the default), or register again and emit `GAP`. */
    readonly restart?: boolean;
}
export interface LiveOptions extends LiveFields, WithoutDecoder {}

/**
 * A registered live query. `E` is what its events can fail with beyond the query's own end: a
 * decode error when it has a decoder, and nothing when it has none.
 */
export interface LiveHandle<A, E = never, RD = never> {
    /** The server's id for the query. It changes when the query is registered again. */
    readonly id: Subscribable<LiveQueryId>;
    /**
     * The events. Every run of the stream is given every event from when it began, and the
     * first run what came before it; a `GAP` comes before the first event after a restart.
     */
    readonly events: Stream.Stream<LiveEvent<A>, SurrealLiveClosedError | E, RD>;
}

// ---------------------------------------------------------------------------------------------
// The implementation
// ---------------------------------------------------------------------------------------------

/** The buffer a live query has unless the caller chooses another (decision 13). */
export const defaultCapacity = 1024;

/** What a reader is given: a notification as the transport gave it, or the mark of a restart. */
type Buffered = LiveNotification | { readonly action: "GAP" };

const gap: Buffered = Object.freeze({ action: "GAP" });

/**
 * What a buffer holds: a notification, and which registration of the query it came from. The
 * first is 0, and each restart counts one more. A reader gives a `GAP` before the first item of
 * a later registration than the last it gave, so the mark itself need not survive a buffer that
 * drops (review finding F18).
 *
 * A restart puts an item with no notification in every buffer, so that a reader waiting on a
 * quiet query is woken and given its `GAP` at once (review finding B-R11). Where a buffer drops
 * it, the next notification still carries the new registration, and the end of the stream gives
 * the owed `GAP` before the end.
 */
interface Item {
    readonly restarts: number;
    readonly notification: LiveNotification | undefined;
}

type Buffer = Queue.Queue<Item, SurrealLiveClosedError | Cause.Done>;

/** A query the server registered: its id, and the same as the value `KILL` is sent with. */
interface Registered {
    readonly id: LiveQueryId;
    readonly uuid: Uuid;
}

/** The options as the implementation reads them, whichever form the caller used. */
interface AnyLiveOptions extends LiveFields {
    readonly decoder?: AnyDecoder | undefined;
}

/** What a `LIVE SELECT` selects. */
const projection = (select: LiveSelection | undefined): BoundQuery => {
    if (select === undefined) return new BoundQuery("*");
    if (select === "diff") return new BoundQuery("DIFF");
    return select.fields !== undefined
        ? surql`type::fields(${select.fields})`
        : surql`VALUE type::field(${select.value})`;
};

/**
 * The `LIVE SELECT` the SDK builds, as 2.2.2's `ManagedLivePromise` built it
 * (`sdk/src/query/live.ts`). Each value is a binding, never text, but for the paths of `fetch`
 * (`fetchPaths`). A server refuses
 * `LIVE SELECT * FROM` a record id, so a record is watched through its table, for the one id.
 */
export const liveSelect = (
    what: LiveResource,
    fields: LiveQueryFields = {},
): Effect.Effect<BoundQuery, SurrealEncodeError> => {
    const head = surql`LIVE SELECT ${projection(fields.select)} FROM`;
    const from =
        what instanceof RecordId
            ? fields.where === undefined
                ? surql`${head} ${what.table} WHERE id = ${what}`
                : surql`${head} ${what.table} WHERE id = ${what} AND (${fields.where})`
            : fields.where === undefined
              ? surql`${head} ${what}`
              : surql`${head} ${what} WHERE (${fields.where})`;
    if (fields.fetch === undefined) return Effect.succeed(from);
    const paths: Array<string> = [];
    for (const [index, name] of fields.fetch.entries()) {
        const path = fieldPath(name);
        if (path === undefined) {
            const cause: NotAFieldPath = { reason: "not-a-field-path", name };
            return Effect.fail(new SurrealEncodeError({ path: `fetch[${index}]`, cause }));
        }
        paths.push(path);
    }
    return Effect.succeed(surql`${from} FETCH ${new BoundQuery(paths.join(", "))}`);
};

/** Why a name of `fetch` was refused before anything was sent: it reads as no field path. */
interface NotAFieldPath {
    readonly reason: "not-a-field-path";
    readonly name: string;
}

/**
 * A name of `fetch` as the text of a field path, or nothing when it reads as none. 2.2.2 wrote
 * `FETCH type::fields($names)`, which a server from 4.0 refuses: it resolves a `FETCH` path when
 * the query is compiled, before any binding is read. So each name is written out, read as a
 * path: parts separated by `.`, each a name, a name already delimited with backticks or `⟨⟩`,
 * or `*`, and after a part any number of indexes, `[n]`, `[*]` or `[$]`. A plain name is written
 * as an identifier escaped by the codec's own rule; the rest are written as they are, once read
 * whole. Anything else is no path, and is refused: no name can end the path or begin another
 * clause, however it is spelt.
 */
const fieldPath = (name: string): string | undefined => {
    const out: Array<string> = [];
    let at = 0;
    for (;;) {
        const char = name[at];
        if (char === "`") {
            // Through the closing backtick; a backslash escapes the character after it.
            let end = at + 1;
            while (end < name.length && name[end] !== "`") end += name[end] === "\\" ? 2 : 1;
            if (end >= name.length || end === at + 1) return undefined;
            out.push(name.slice(at, end + 1));
            at = end + 1;
        } else if (char === "⟨") {
            const end = name.indexOf("⟩", at + 1);
            if (end < 0 || end === at + 1 || name.slice(at + 1, end).includes("\\")) {
                return undefined;
            }
            out.push(name.slice(at, end + 1));
            at = end + 1;
        } else if (char === "*") {
            out.push("*");
            at += 1;
        } else {
            let end = at;
            while (end < name.length && !".[`⟨⟩]".includes(name[end] ?? "")) end += 1;
            if (end === at) return undefined;
            out.push(escapeIdent(name.slice(at, end)));
            at = end;
        }
        while (name[at] === "[") {
            const end = name.indexOf("]", at);
            if (end < 0 || !/^(?:\d+|\*|\$)$/.test(name.slice(at + 1, end))) return undefined;
            out.push(name.slice(at, end + 1));
            at = end + 1;
        }
        if (at === name.length) return out.join("");
        if (name[at] !== ".") return undefined;
        out.push(".");
        at += 1;
    }
};

/**
 * The `KILL` of the query a late answer to a `LIVE SELECT` registered: the one statement's
 * result, a UUID. Any other answer registered nothing.
 */
export const killLate =
    (session: SessionRoute["session"]) =>
    (raw: unknown): Call | undefined => {
        const first: unknown = Array.isArray(raw) && raw.length === 1 ? raw[0] : undefined;
        if (typeof first !== "object" || first === null) return undefined;
        if (Reflect.get(first, "status") !== "OK") return undefined;
        const uuid: unknown = Reflect.get(first, "result");
        if (!(uuid instanceof Uuid)) return undefined;
        return {
            method: "query",
            params: ["KILL $uuid", { uuid }],
            ...(session === undefined ? {} : { session }),
        };
    };

/**
 * Sends one query the SDK built, on the route's session, and reads the result of its one
 * statement.
 */
const sendOne = (
    route: SessionRoute,
    query: BoundQuery,
    checked: boolean,
    timeout?: Duration.Duration,
): Effect.Effect<unknown, CallFailure> =>
    // Rendered first, as every operation is: a name that two bindings give different values, in
    // a `where` joined from two queries, is refused, and nothing is sent (review finding N11).
    Effect.flatMap(render(query), (rendered) => {
        const plain: Call = {
            method: "query",
            params: [rendered.query, rendered.bindings],
            ...(route.session === undefined ? {} : { session: route.session }),
            ...(timeout === undefined ? {} : { timeout }),
        };
        // A registration carries the session's check, made again where it is written, so one
        // queued while its session closed is refused unsent (decision 33). A `KILL` carries none:
        // it cleans up, and is sent whatever became of the session.
        const recheck = checked ? route.recheck : undefined;
        // A registration answered after its deadline is killed: the query its answer names.
        const call = checked ? { ...plain, compensate: killLate(route.session) } : plain;
        return Effect.flatMap(
            recheck === undefined
                ? route.transport.request(call)
                : route.transport.request({ ...call, recheck }),
            (raw) => Effect.flatMap(readAnswers(raw), single),
        );
    });

/**
 * How a query is registered: what is waited for first, interruptibly, and what is sent, which
 * cannot be interrupted half-way (decision 21). A caller's timeout or interruption ends the
 * wait for the session's start or for a connection; once the `LIVE SELECT` is written, its answer
 * is waited for, so that what it registered is killed.
 */
interface Registration {
    readonly before: Effect.Effect<void, CallFailure>;
    readonly send: Effect.Effect<Registered, CallFailure>;
}

/**
 * Registers the query, once the session admits it and the transport has a connection. The
 * server answers a `LIVE SELECT` with the query's id, a UUID. The caller's registration waits
 * for the connection within the request timeout (`admittedWithin`), and what the wait left of
 * it is the registration's own `timeout`, as for `begin`: one deadline covers both (decision
 * 19). A restart, which no caller waits on, waits for as long as the reconnect takes.
 */
const register = (
    route: SessionRoute,
    what: LiveResource,
    fields: LiveQueryFields | undefined,
    caller: boolean,
): Registration => {
    // What the caller's wait left of the request timeout, set by `before`.
    let left: Duration.Duration | undefined;
    return {
        before: caller
            ? Effect.gen(function* () {
                  // The limit of `withRequestTimeout` around the caller, else the configured one.
                  const limit = yield* limitOf(route.requestTimeout);
                  const began = yield* Clock.currentTimeMillis;
                  yield* admittedWithin(route);
                  if (limit === undefined) return;
                  const waited = (yield* Clock.currentTimeMillis) - began;
                  left = Duration.millis(Math.max(0, Duration.toMillis(limit) - waited));
              })
            : Effect.andThen(route.admit, untilConnected(route.transport)),
        send: Effect.suspend(() =>
            Effect.flatMap(
                Effect.flatMap(liveSelect(what, fields), (query) =>
                    sendOne(route, query, true, left),
                ),
                (answer) =>
                    answer instanceof Uuid
                        ? Effect.succeed({ id: LiveQueryId(answer.toString()), uuid: answer })
                        : Effect.fail(
                              new SurrealProtocolError({
                                  reason: "unexpected-answer",
                                  cause: answer,
                              }),
                          ),
            ),
        ),
    };
};

/**
 * Attaches to an id the caller gave, once the session admits it: nothing is sent. The UUID is
 * the value `KILL` is sent with; text that is no UUID names no query.
 */
const attached = (route: SessionRoute, id: LiveQueryId): Registration => ({
    before: route.admit,
    send: Effect.try({
        try: () => ({ id, uuid: new Uuid(id) }),
        catch: (cause) => new SurrealEncodeError({ path: "id", cause }),
    }),
});

/**
 * Kills the query within the cleanup's limit. A failure is logged. A `KILL` the server refused
 * with a transaction conflict did nothing, and is sent again, a bounded number of times. It is
 * not admitted: a cleanup is tried whatever the session's state, and a session that was detached
 * took its queries with it, which the server says.
 */
const kill = (route: SessionRoute, registered: Registered): Effect.Effect<void> =>
    tryBounded(
        "kill",
        sendOne(route, surql`KILL ${registered.uuid}`, false),
        isTransactionConflict,
    );

/** A notification as the caller sees it, its value decoded. */
const eventOf = <A, R>(
    decode: Decode<A, R>,
    item: Buffered,
): Effect.Effect<LiveEvent<A>, SurrealDecodeError, R> => {
    if (item.action === "GAP") return Effect.succeed({ action: "GAP" });
    const { action, record, value } = item;
    // The transport reads the frame; a notification of a record that is no record id is a broken
    // frame, which the transport should have refused. It is a defect, not a failure of the query.
    if (!(record instanceof RecordId)) {
        return Effect.die(new SurrealProtocolError({ reason: "unexpected-answer", cause: record }));
    }
    return Effect.map(decode(value, 0), (decoded) => ({ action, id: record, value: decoded }));
};

/**
 * The capacity of the buffer the caller chose. Only a positive whole number can hold events: any
 * other is a mistake in the program, and a defect.
 */
const capacityOf = (options: AnyLiveOptions | undefined): Effect.Effect<number> => {
    const capacity = options?.buffer?.capacity ?? defaultCapacity;
    return Number.isSafeInteger(capacity) && capacity > 0
        ? Effect.succeed(capacity)
        : Effect.die(
              `surrealdb: a live query's buffer holds a positive whole number of events, not ${capacity}`,
          );
};

/**
 * Opens a live query: registers it with `registration`, or attaches to what it gives without
 * registering, buffers its notifications in the scope, and kills it when the scope closes.
 */
const open = (
    route: SessionRoute,
    registering: Registration,
    again: Registration | undefined,
    options: AnyLiveOptions | undefined,
): Effect.Effect<
    LiveHandle<unknown, SurrealDecodeError, NonNullable<unknown>>,
    CallFailure,
    Scope.Scope | Capability.Live
> =>
    Effect.gen(function* () {
        const live = yield* Capability.Live;
        if (live.connection !== route.transport.connection) {
            return yield* Effect.fail(new SurrealUsageError({ reason: "other-connection" }));
        }
        const decode: Decode<unknown, NonNullable<unknown>> = options?.decoder === undefined
            ? (input) => Effect.succeed(input)
            : yield* load(options.decoder);
        const capacity = yield* capacityOf(options);
        const strategy = options?.buffer?.strategy ?? "fail";
        // The transport holds what it received for the query under the same rule, until the
        // reader below takes it.
        const transportBuffer = Object.freeze({ capacity, strategy });
        const bufferOf = (): Effect.Effect<Buffer> =>
            strategy === "sliding"
                ? Queue.sliding<Item, SurrealLiveClosedError | Cause.Done>(capacity)
                : Queue.dropping<Item, SurrealLiveClosedError | Cause.Done>(capacity);
        // Every reader has its own buffer, and is given every event from when it began to read,
        // as each iterator of 2.2.2 was (review finding F19). The first reader is given this one,
        // which holds what came before anyone read. A reader's buffer is dropped when it stops.
        const first = yield* bufferOf();
        let firstTaken = false;
        const buffers = new Set<Buffer>([first]);
        // How the query ended, once it has: a reader that begins after is given only the end.
        let ended: SurrealLiveClosedError | undefined;
        let restarts = 0;
        const end = (error: SurrealLiveClosedError): Effect.Effect<void> =>
            Effect.suspend(() => {
                if (ended !== undefined) return Effect.void;
                ended = error;
                return Effect.forEach([...buffers], (held) => Queue.fail(held, error), {
                    discard: true,
                });
            });
        // Closing the scope ends the stream last, after the reader and the kill: what is
        // buffered is still delivered, then the end.
        yield* Effect.addFinalizer(() =>
            end(new SurrealLiveClosedError({ reason: "killed", cause: undefined })),
        );

        // The query the server holds now, and whether it still holds it. Only then is it killed,
        // and by its current id, which a restart changes.
        // `current` is set in the same uninterruptible step that registers, so a scope closed
        // the moment registration is answered still kills what was registered.
        let held = true;
        let current: Registered | undefined;
        yield* registering.before;
        const registered = yield* Effect.acquireRelease(
            Effect.tap(registering.send, (query) =>
                Effect.sync(() => {
                    current = query;
                }),
            ),
            () => (held && current !== undefined ? kill(route, current) : Effect.void),
        );
        const id = yield* SubscriptionRef.make(registered.id);

        const overflowed = new SurrealLiveClosedError({ reason: "overflow", cause: undefined });
        /**
         * Buffers one notification for every reader. Under `fail`, a full buffer ends the query
         * for every reader, after what each holds.
         */
        const buffer = (
            notification: LiveNotification,
        ): Effect.Effect<void, SurrealLiveClosedError> =>
            Effect.suspend(() => {
                const item: Item = { restarts, notification };
                let full = false;
                for (const held of buffers) {
                    if (!Queue.offerUnsafe(held, item)) full = true;
                }
                return full && strategy === "fail" ? Effect.fail(overflowed) : Effect.void;
            });

        /** Reads one registration's notifications, then decides what the end of them means. */
        const read = (query: Registered): Effect.Effect<void> =>
            Effect.matchEffect(
                Stream.runForEach(live.notifications(query.id, transportBuffer), buffer),
                {
                    // The transport ends a query's notifications with a failure that says why. One that
                    // ends without saying has nothing more to give, as a killed query has none.
                    onSuccess: () => {
                        held = false;
                        return end(
                            new SurrealLiveClosedError({ reason: "killed", cause: undefined }),
                        );
                    },
                    onFailure: (error) => {
                        // Decided by the reason, not by which buffer overflowed: only a query
                        // that went with its connection, or that the server ended, is known to be
                        // gone. Any other end, the transport's own overflow among them, keeps
                        // the obligation to kill it (review finding N14).
                        if (error.reason !== "killed" && error.reason !== "disconnected") {
                            return end(error);
                        }
                        held = false;
                        return error.reason === "disconnected" && again !== undefined
                            ? restart(again)
                            : end(error);
                    },
                },
            );

        /**
         * Registers the query again, after its connection ended. The wait for a new connection
         * can be interrupted, so a scope closed while there is none closes at once. Registration
         * cannot be interrupted half-way, and the new id is taken in the same step, so a scope
         * that closes meanwhile kills the new query.
         */
        const restart = (registration: Registration): Effect.Effect<void> =>
            Effect.matchEffect(
                Effect.andThen(
                    registration.before,
                    Effect.uninterruptible(
                        Effect.tap(registration.send, (query) =>
                            Effect.andThen(
                                Effect.sync(() => {
                                    current = query;
                                    held = true;
                                    restarts += 1;
                                    // Wakes every reader with the restart, even on a quiet
                                    // query. A buffer that is full drops it, and its reader
                                    // is given the `GAP` with the next item or at the end.
                                    const restarted: Item = { restarts, notification: undefined };
                                    for (const buffer of buffers) {
                                        Queue.offerUnsafe(buffer, restarted);
                                    }
                                }),
                                SubscriptionRef.set(id, query.id),
                            ),
                        ),
                    ),
                ),
                {
                    onFailure: (cause) =>
                        end(new SurrealLiveClosedError({ reason: "restart-failed", cause })),
                    onSuccess: read,
                },
            );

        // The reader starts now, before `live` answers, so the query is read from the moment it
        // is registered.
        yield* Effect.forkScoped(read(registered), { startImmediately: true });

        /** One reader's buffer: the first, or a new one that holds what comes from now on. */
        const take = Effect.gen(function* () {
            if (!firstTaken) {
                firstTaken = true;
                return { held: first, since: 0 };
            }
            const held = yield* bufferOf();
            if (ended === undefined) buffers.add(held);
            else yield* Queue.fail(held, ended);
            return { held, since: restarts };
        });

        /**
         * What one reader is given: its buffer, with a `GAP` before each later registration, and
         * one owed to it before the end when the query restarted since its last item.
         */
        const events = Stream.unwrap(
            Effect.map(take, ({ held, since }) => {
                let last = since;
                const owed = (): Stream.Stream<Buffered> => {
                    if (restarts <= last) return Stream.empty;
                    last = restarts;
                    return Stream.make(gap);
                };
                const given = Stream.flatMap(
                    Stream.fromQueue(held),
                    (item): Stream.Stream<Buffered> => {
                        const notification =
                            item.notification === undefined
                                ? Stream.empty
                                : Stream.make(item.notification);
                        if (item.restarts <= last) return notification;
                        last = item.restarts;
                        return Stream.concat(Stream.make(gap), notification);
                    },
                );
                return Stream.ensuring(
                    Stream.catchTag(given, "SurrealLiveClosedError", (error) =>
                        Stream.concat(Stream.suspend(owed), Stream.fail(error)),
                    ),
                    Effect.sync(() => {
                        buffers.delete(held);
                    }),
                );
            }),
        );

        return {
            id: { current: SubscriptionRef.get(id), changes: SubscriptionRef.changes(id) },
            events: Stream.mapEffect(events, (item) => eventOf(decode, item)),
        };
    });

/** What a session gains for live queries. */
export interface LiveOperations {
    readonly live: Session["live"];
    readonly liveOf: Session["liveOf"];
}

/**
 * Builds a session's `live` and `liveOf`, given the route of the session's calls.
 *
 * `live` registers a `LIVE SELECT * FROM` the table, or of the one record, and `liveOf` attaches
 * to the id of a query the caller registered itself, which must be a UUID: other text fails with
 * `SurrealEncodeError` before anything is sent. Both refuse a `Capability.Live` of another
 * connection than the client's with `SurrealUsageError` of reason `other-connection`.
 */
export const liveOn = (route: SessionRoute): LiveOperations => {
    function live<D extends AnyDecoder>(
        what: LiveResource,
        options: LiveFields & WithDecoder<D>,
    ): Effect.Effect<
        LiveHandle<Decoded<D>, SurrealDecodeError, DecoderServices<D>>,
        CallFailure,
        Scope.Scope | Capability.Live
    >;
    function live<const O extends LiveOptions = LiveOptions>(
        what: LiveResource,
        options?: LiveOptions & WithoutDecoder & O & NoIndexSignature<O>,
    ): Effect.Effect<LiveHandle<unknown>, CallFailure, Scope.Scope | Capability.Live>;
    function live(
        what: LiveResource,
        options?: AnyLiveOptions,
    ): Effect.Effect<
        LiveHandle<unknown, SurrealDecodeError, NonNullable<unknown>>,
        CallFailure,
        Scope.Scope | Capability.Live
    > {
        return operation("live")(function* () {
            yield* annotate({ target: what });
            return yield* open(
                route,
                register(route, what, options, true),
                options?.restart === true ? register(route, what, options, false) : undefined,
                options,
            );
        })();
    }

    function liveOf<D extends AnyDecoder>(
        id: LiveQueryId,
        options: Omit<LiveFields, "restart"> & WithDecoder<D>,
    ): Effect.Effect<
        LiveHandle<Decoded<D>, SurrealDecodeError, DecoderServices<D>>,
        CallFailure,
        Scope.Scope | Capability.Live
    >;
    function liveOf<
        const O extends Omit<LiveFields, "restart"> & WithoutDecoder = Omit<LiveFields, "restart"> &
            WithoutDecoder,
    >(
        id: LiveQueryId,
        options?: Omit<LiveFields, "restart"> & WithoutDecoder & O & NoIndexSignature<O>,
    ): Effect.Effect<LiveHandle<unknown>, CallFailure, Scope.Scope | Capability.Live>;
    function liveOf(
        id: LiveQueryId,
        options?: Omit<AnyLiveOptions, "restart">,
    ): Effect.Effect<
        LiveHandle<unknown, SurrealDecodeError, NonNullable<unknown>>,
        CallFailure,
        Scope.Scope | Capability.Live
    > {
        // Never restarted, whatever the options hold at run time.
        return operation("liveOf")(function* () {
            return yield* open(route, attached(route, id), undefined, {
                ...(options?.buffer === undefined ? {} : { buffer: options.buffer }),
                ...(options?.decoder === undefined ? {} : { decoder: options.decoder }),
            });
        })();
    }

    return Object.freeze({ live, liveOf });
};

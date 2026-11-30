import type { Uuid } from "@surrealdb/sqon";
import type { ConnectionController } from "../controller";
import {
    CallTerminatedError,
    ConnectionUnavailableError,
    LiveOverflowError,
    LiveSubscriptionError,
} from "../errors";
import type { AbortScope } from "../internal/abort";
import { Query } from "../query";
import type { LiveMessage, LiveResource, Session } from "../types";
import { BoundQuery } from "./bound-query";
import { ChannelIterator, type ChannelOverflow } from "./channel-iterator";

/** What a live subscription does when a reader's buffer is full. See `LiveBufferOptions`. */
export type LiveOverflow = ChannelOverflow;

// Kill does not compute paramters yet :(
function newKill(id: Uuid): BoundQuery {
    return new BoundQuery(`KILL u"${id.toString()}"`);
}

/**
 * Kill a live query on the server. Kills and registrations on the same table conflict with one
 * another, so a kill which is reported as a conflict, and so did nothing, is retried, rather than
 * leaving behind a live query which nobody is listening to.
 */
function killLive(controller: ConnectionController, session: Session, id: Uuid): Query {
    return new Query(controller, {
        query: newKill(id),
        transaction: undefined,
        session,
        json: false,
        retry: true,
    });
}

/**
 * Whether an error means the connection is gone, and with it every live query it held, so that a
 * subscription being torn down has nothing left to kill.
 */
function isConnectionGone(error: unknown): boolean {
    return error instanceof ConnectionUnavailableError || error instanceof CallTerminatedError;
}

/**
 * Tie a subscription to the signals it was made with, so that it is killed when they abort.
 *
 * The signals belong to the subscription from here on, rather than to the call which made it, as it
 * outlives that call. `unwatch` lets go of them, and the subscription calls it however it ends.
 */
function watchAbort(
    abort: AbortScope | undefined,
    onAbort: () => void,
): { unwatch: () => void } | undefined {
    const signal = abort?.signal;

    if (!abort || !signal) return undefined;

    signal.addEventListener("abort", onAbort, { once: true });

    return {
        unwatch: () => {
            signal.removeEventListener("abort", onAbort);
            abort.dispose();
        },
    };
}

/**
 * Bounds the notifications a live subscription holds for each reader which falls behind.
 */
export interface LiveBufferOptions {
    /** The most notifications held for one reader at once */
    capacity: number;
    /**
     * What to do with a notification which arrives while a reader's buffer is full: drop the oldest
     * to make room for it, or end that reader's iteration with a {@link LiveOverflowError} once it
     * has read the notifications held.
     *
     * @default "drop-oldest"
     */
    onOverflow?: LiveOverflow;
}

/**
 * How many notifications are kept for a subscription which nobody has iterated yet, when its
 * buffer is not bounded. The oldest are dropped past it.
 */
const UNREAD_LIMIT = 1024;

/**
 * Hands each notification of a live query to every reader of its subscription.
 *
 * Notifications which arrive before anything iterates the subscription are kept, and handed to the
 * first reader, so that one which is awaited, and then iterated after some other asynchronous work,
 * loses nothing in between.
 */
class LiveBroadcast<T> {
    #channels = new Set<ChannelIterator<LiveMessage<T>>>();
    #buffer: LiveBufferOptions | undefined;
    /** Kept until the first reader arrives, then `undefined` */
    #unread: LiveMessage<T>[] | undefined = [];
    /** Whether the unread notifications overflowed a buffer bounded with `"error"` */
    #unreadOverflowed = false;
    /** Whether the subscription has ended, so that a first reader arriving late ends after them */
    #closed = false;
    #resubscribed = new Set<() => void>();

    constructor(buffer?: LiveBufferOptions) {
        this.#buffer = buffer;
    }

    /** A reader: the first one is handed the notifications which arrived before it */
    attach(): ChannelIterator<LiveMessage<T>> {
        const channel = new ChannelIterator<LiveMessage<T>>(
            () => {
                this.#channels.delete(channel);
            },
            this.#buffer && {
                capacity: this.#buffer.capacity,
                onOverflow: this.#buffer.onOverflow,
                overflowError: (capacity) => new LiveOverflowError(capacity),
            },
        );

        const unread = this.#unread;
        this.#unread = undefined;

        for (const message of unread ?? []) {
            channel.submit(message);
        }

        if (this.#unreadOverflowed && this.#buffer) {
            channel.fail(new LiveOverflowError(this.#buffer.capacity));
        } else if (this.#closed) {
            channel.close();
        } else {
            this.#channels.add(channel);
        }

        return channel;
    }

    submit(message: LiveMessage<T>): void {
        const unread = this.#unread;

        if (unread) {
            if (this.#unreadOverflowed) return;

            const limit = this.#buffer?.capacity ?? UNREAD_LIMIT;

            if (unread.length >= limit) {
                if (this.#buffer?.onOverflow === "error") {
                    this.#unreadOverflowed = true;
                    return;
                }

                unread.shift();
            }

            unread.push(message);
            return;
        }

        for (const channel of this.#channels) {
            channel.submit(message);
        }
    }

    /** Ends every reader once it has read what it holds */
    close(): void {
        this.#closed = true;

        for (const channel of this.#channels) {
            channel.close();
        }
    }

    /** Ends every reader at once */
    cancel(): void {
        this.#closed = true;
        this.#unread = undefined;

        for (const channel of this.#channels) {
            channel.cancel();
        }
    }

    onResubscribe(listener: () => void): () => void {
        this.#resubscribed.add(listener);
        return () => this.#resubscribed.delete(listener);
    }

    resubscribed(): void {
        for (const listener of this.#resubscribed) {
            listener();
        }
    }
}

/**
 * Represents a subscription to a LIVE SELECT query
 */
export abstract class LiveSubscription<T = Record<string, unknown>>
    implements AsyncIterable<LiveMessage<T>>
{
    /**
     * The ID of the live subscription. Note that this id might change after
     * a live query has been restarted.
     */
    abstract get id(): Uuid;

    /**
     * Returns whether this LiveQuery is managed by the driver and may be automatically
     * restarted once the connection is re-established.
     */
    abstract get isManaged(): boolean;

    /**
     * The live resource that this subscription is tracking, if any.
     */
    abstract get resource(): LiveResource | undefined;

    /**
     * Whether the LiveQuery is considered alive. Although the connection may be
     * disconnected, the LiveQuery may still be alive if it is managed by the driver.
     */
    abstract get isAlive(): boolean;

    /**
     * Kill the live subscription and stop receiving updates
     */
    abstract kill(): Promise<void>;

    /**
     * The async iterator for the live subscription
     */
    abstract [Symbol.asyncIterator](): AsyncIterator<LiveMessage<T>>;

    /**
     * Listen for the live query being registered again after the connection was re-established.
     *
     * A managed subscription re-registers its live query on reconnect, under a new id. The server
     * does not replay what changed while the connection was down, so notifications may have been
     * missed in between: a reader which needs every change reads the records again here. The
     * listener is called once the query is registered again, before any notification of the new
     * registration is delivered. An unmanaged subscription is never re-registered.
     *
     * @param listener Called each time the live query is registered again
     * @returns A function which stops listening
     */
    onResubscribe(_listener: () => void): () => void {
        return () => {};
    }

    /**
     * Subscribe to the live subscription and return an unsubscribe function
     */
    public subscribe(handler: (message: LiveMessage<T>) => void): () => void {
        let killed = false;

        (async () => {
            for await (const message of this) {
                if (killed) {
                    return;
                }

                handler(message);
            }
        })();

        return () => {
            killed = true;
        };
    }
}

/**
 * A managed live subscription that is automatically restarted when the connection
 * is re-established.
 */
export class ManagedLiveSubscription<T = Record<string, unknown>> extends LiveSubscription<T> {
    #currentId!: Uuid;
    #controller: ConnectionController;
    #resource: LiveResource;
    #session: Session;
    #query: Query;
    #killed = false;
    #serverKilled = false;
    #broadcast: LiveBroadcast<T>;
    #unsubscribe: () => void;
    #unwatch: () => void = () => {};
    #killing: Promise<void> | undefined;
    #stream: AsyncIterator<LiveMessage> | undefined;
    #ready: Promise<void> = Promise.resolve();

    /**
     * @param abort When given, the subscription is killed once its signal aborts, and the scope is
     *              let go of when the subscription ends.
     * @param buffer When given, bounds the notifications held for each reader.
     */
    constructor(
        controller: ConnectionController,
        resource: LiveResource,
        session: Session,
        query: Query,
        abort?: AbortScope,
        buffer?: LiveBufferOptions,
    ) {
        super();
        this.#controller = controller;
        this.#resource = resource;
        this.#session = session;
        this.#query = query;
        this.#broadcast = new LiveBroadcast(buffer);
        this.#unwatch = watchAbort(abort, () => void this.#abandon())?.unwatch ?? this.#unwatch;

        this.#unsubscribe = this.#controller.subscribe("connected", () => {
            // Re-establish the subscription in the background on reconnect.
            this.#listen().then(
                () => {
                    if (!this.#killed && !this.#serverKilled) this.#broadcast.resubscribed();
                },
                () => {
                    // Errors are already surfaced via propagateError inside #listen.
                },
            );
        });

        if (this.#controller.status === "connected") {
            this.#ready = this.#listen();

            // Awaiting `ready()` is optional, and the registration fails with the connection it
            // was made on - which `#listen` has already reported on the error channel - so the
            // promise is kept from going unhandled. Callers who do await it still see it fail.
            this.#ready.catch(() => {});
        }
    }

    /**
     * Resolves once the live query has been registered on the server and this
     * client is subscribed to its notification stream. Callers can await this
     * before issuing writes to guarantee no notification is missed.
     */
    public ready(): Promise<void> {
        return this.#ready;
    }

    public get id(): Uuid {
        return this.#currentId;
    }

    public get isManaged(): boolean {
        return true;
    }

    public get resource(): LiveResource {
        return this.#resource;
    }

    public override onResubscribe(listener: () => void): () => void {
        return this.#broadcast.onResubscribe(listener);
    }

    public get isAlive(): boolean {
        // Alive until permanent teardown: killed explicitly, the owning session
        // destroyed, or the connection closed for good. hasSession() stays true
        // across a transient reconnect, whose state is not cleared.
        return !this.#killed && !this.#serverKilled && this.#controller.hasSession(this.#session);
    }

    /**
     * Kill the live subscription. Killing it again, or after its signal aborted, is a no-op which
     * waits for the first kill, so that a `finally` block can kill it whatever came first.
     */
    public kill(): Promise<void> {
        this.#killing ??= this.#kill();

        return this.#killing;
    }

    async #kill(): Promise<void> {
        this.#killed = true;
        this.#unwatch();
        this.#broadcast.cancel();
        this.#unsubscribe();
        this.#release(this.#stream);

        if (this.id) {
            await killLive(this.#controller, this.#session, this.id);
        }
    }

    public [Symbol.asyncIterator](): AsyncIterator<LiveMessage<T>> {
        if (this.#killed) {
            throw new LiveSubscriptionError("Subscription has been killed");
        }

        return this.#broadcast.attach();
    }

    /**
     * The signal of the subscription aborted: end it like a kill does, and tell the server.
     *
     * Aborting is the normal end of a live stream, so iteration ends cleanly rather than throwing,
     * and `isAlive` turns false at once. A failure to kill is reported on the error channel, unless it
     * is only that the connection is gone, which takes the live query with it.
     */
    async #abandon(): Promise<void> {
        try {
            await this.kill();
        } catch (err: unknown) {
            if (!isConnectionGone(err)) {
                this.#controller.propagateError(new LiveSubscriptionError(err));
            }
        }
    }

    async #killRegistered(id: Uuid): Promise<void> {
        try {
            await killLive(this.#controller, this.#session, id);
        } catch (err: unknown) {
            if (!isConnectionGone(err)) {
                this.#controller.propagateError(new LiveSubscriptionError(err));
            }
        }
    }

    async #listen(): Promise<void> {
        let messageStream: AsyncIterable<LiveMessage>;

        try {
            const [id] = await this.#query.collect<[Uuid]>();

            this.#currentId = id;

            // Killed while this was in flight, so that the server registered a live query which
            // nobody is going to listen to, and which only a kill can end
            if (this.#killed) {
                await this.#killRegistered(id);
                return;
            }

            // Subscribe to the notification stream immediately after the query
            // resolves. The engine buffers any notification that arrived before
            // this point, so the window between server registration and this
            // subscription cannot drop notifications.
            messageStream = this.#controller.liveQuery(id);
            this.#stream = messageStream[Symbol.asyncIterator]();
        } catch (err: unknown) {
            const error = new LiveSubscriptionError(err);

            // Nobody is left to hear of a registration which was given up on because the
            // subscription was killed while it waited to be sent, which is not a failure
            if (!this.#killed) this.#controller.propagateError(error);

            throw error;
        }

        // Fan out notifications to consumers in the background; the round-trip
        // is complete, so #listen (and thus ready()) may resolve now.
        void this.#consume(this.#stream as AsyncIterator<LiveMessage>);
    }

    /**
     * Stop reading the notifications of a live query which has ended, which releases the engine's
     * hold on them. A server which does not announce the end of a killed live query would otherwise
     * leave it held for as long as the connection lasts.
     */
    #release(stream: AsyncIterator<LiveMessage> | undefined): void {
        stream?.return?.()?.catch(() => {});
    }

    async #consume(stream: AsyncIterator<LiveMessage>): Promise<void> {
        try {
            for await (const message of { [Symbol.asyncIterator]: () => stream }) {
                this.#broadcast.submit(message as LiveMessage<T>);

                // A server-side KILLED (e.g. the subscription's table was
                // removed) is terminal: deliver it, stop tracking, and do not
                // restart on reconnect. isAlive flips to false. Each reader still
                // reads what it holds, KILLED last.
                if (message.action === "KILLED") {
                    this.#serverKilled = true;
                    this.#unwatch();
                    this.#unsubscribe();
                    this.#broadcast.close();

                    return;
                }
            }
        } catch (err: unknown) {
            this.#controller.propagateError(new LiveSubscriptionError(err));
        }
    }
}

/**
 * An unmanaged live subscription which is constructed with only
 * a known pre-existing ID. This subscription will not be automatically
 * restarted when the connection is re-established.
 */
export class UnmanagedLiveSubscription<T = Record<string, unknown>> extends LiveSubscription<T> {
    #id: Uuid;
    #controller: ConnectionController;
    #session: Session;
    #killed = false;
    #serverKilled = false;
    #unwatch: () => void = () => {};
    #killing: Promise<void> | undefined;
    #stream: AsyncIterator<LiveMessage> | undefined;
    #broadcast: LiveBroadcast<T>;

    /**
     * @param abort When given, the subscription is killed once its signal aborts, and the scope is
     *              let go of when the subscription ends.
     * @param buffer When given, bounds the notifications held for each reader.
     */
    constructor(
        controller: ConnectionController,
        session: Session,
        id: Uuid,
        abort?: AbortScope,
        buffer?: LiveBufferOptions,
    ) {
        super();
        this.#controller = controller;
        this.#session = session;
        this.#id = id;
        const broadcast = new LiveBroadcast<T>(buffer);
        this.#broadcast = broadcast;

        if (this.#controller.status !== "connected") {
            throw new ConnectionUnavailableError();
        }

        this.#unwatch = watchAbort(abort, () => void this.#abandon())?.unwatch ?? this.#unwatch;

        (async () => {
            const messageStream = controller.liveQuery(id);
            const stream = messageStream[Symbol.asyncIterator]();
            this.#stream = stream;

            for await (const message of { [Symbol.asyncIterator]: () => stream }) {
                broadcast.submit(message as LiveMessage<T>);

                // A server-side KILLED is terminal: deliver it, then stop.
                // isAlive flips to false.
                if (message.action === "KILLED") {
                    this.#serverKilled = true;
                    break;
                }
            }

            this.#unwatch();

            // Each reader still reads what it holds, KILLED last
            broadcast.close();
        })();
    }

    /** The signal of the subscription aborted: end it like a kill does, and tell the server */
    async #abandon(): Promise<void> {
        try {
            await this.kill();
        } catch (err: unknown) {
            if (!isConnectionGone(err)) {
                this.#controller.propagateError(new LiveSubscriptionError(err));
            }
        }
    }

    public get id(): Uuid {
        return this.#id;
    }

    public get isManaged(): boolean {
        return false;
    }

    public get resource(): undefined {
        return undefined;
    }

    public get isAlive(): boolean {
        // Alive until permanent teardown: killed explicitly, the owning session
        // destroyed, or the connection closed for good. hasSession() stays true
        // across a transient reconnect, whose state is not cleared.
        return !this.#killed && !this.#serverKilled && this.#controller.hasSession(this.#session);
    }

    /**
     * Kill the live subscription. Killing it again, or after its signal aborted, is a no-op which
     * waits for the first kill, so that a `finally` block can kill it whatever came first.
     */
    public kill(): Promise<void> {
        this.#killing ??= this.#kill();

        return this.#killing;
    }

    async #kill(): Promise<void> {
        this.#killed = true;
        this.#unwatch();
        this.#broadcast.cancel();
        this.#stream?.return?.()?.catch(() => {});

        if (this.id) {
            await killLive(this.#controller, this.#session, this.id);
        }
    }

    public [Symbol.asyncIterator](): AsyncIterator<LiveMessage<T>> {
        if (this.#killed) {
            throw new LiveSubscriptionError("Subscription has been killed");
        }

        return this.#broadcast.attach();
    }
}

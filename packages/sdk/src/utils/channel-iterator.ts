type Waiter<T> = {
    resolve: (result: IteratorResult<T>) => void;
    reject: (error: unknown) => void;
};

import { SurrealError } from "../errors";

/** What a full channel does with a new value: drop its oldest, or fail once read */
export type ChannelOverflow = "drop-oldest" | "error";

/** Options bounding the values a {@link ChannelIterator} holds for a slow reader */
export interface ChannelOptions {
    /** The most values held at once, unbounded when absent */
    capacity?: number;
    /**
     * What to do with a value submitted while full: drop the oldest, or end the iteration with
     * `overflowError` once the values held have been read.
     *
     * @default "drop-oldest"
     */
    onOverflow?: ChannelOverflow;
    /** The error to end the iteration with when `onOverflow` is `"error"` */
    overflowError?: (capacity: number) => unknown;
}

/**
 * The channel iterator is a utility class that allows you to submit values to an async iterator.
 */
export class ChannelIterator<T> implements AsyncIterable<T>, AsyncIterator<T> {
    #cancelled = false;
    #queue: T[] = [];
    #waiters: Waiter<T>[] = [];
    #cleanup?: () => void;
    #options: ChannelOptions;
    /** Set when the channel ends gracefully: the values held are read first */
    #ending: { error?: unknown; failed: boolean } | undefined;

    constructor(cleanup?: () => void, options: ChannelOptions = {}) {
        this.#cleanup = cleanup;
        this.#options = options;
    }

    next(): Promise<IteratorResult<T>> {
        // An ending channel still hands over what it holds before it ends
        if (this.#ending) {
            if (this.#queue.length > 0) {
                return Promise.resolve({ value: this.#queue.shift() as T, done: false });
            }

            const { error, failed } = this.#ending;

            if (failed) {
                this.#ending = { failed: false };
                return Promise.reject(error);
            }

            return Promise.resolve({ value: undefined, done: true });
        }

        if (this.#cancelled) {
            return Promise.resolve({
                value: undefined,
                done: true,
            });
        }

        if (this.#queue.length > 0) {
            return Promise.resolve({
                value: this.#queue.shift() as T,
                done: false,
            });
        }

        // Every reader is remembered, in the order it asked. A single slot would leave an earlier
        // reader's promise unsettled forever the moment a second one arrived.
        return new Promise<IteratorResult<T>>((resolve, reject) => {
            this.#waiters.push({ resolve, reject });
        });
    }

    return(): Promise<IteratorResult<T>> {
        this.#ending = undefined;
        this.#queue = [];
        this.#end();

        return Promise.resolve({
            value: undefined,
            done: true,
        });
    }

    throw(error?: unknown): Promise<IteratorResult<T>> {
        // Cancel the iterator immediately - protocol errors should terminate the stream
        this.#end();

        // Propagate the error to the consumer
        return Promise.reject(error);
    }

    [Symbol.asyncIterator]() {
        return this;
    }

    submit(value: T): void {
        if (this.#cancelled) return;

        const waiter = this.#waiters.shift();

        if (waiter) {
            // Taken out of the queue before it is resolved. A second value submitted before the
            // consumer asks for the next one would otherwise resolve this same, already settled
            // promise, and every value but the first of a burst would be lost.
            waiter.resolve({ value, done: false });
            return;
        }

        const { capacity, onOverflow = "drop-oldest" } = this.#options;

        if (capacity !== undefined && this.#queue.length >= capacity) {
            if (onOverflow === "error") {
                // The values already held are still read; the error follows them
                this.fail(
                    this.#options.overflowError?.(capacity) ??
                        new SurrealError(
                            `A channel received more than ${capacity} values before they were read`,
                        ),
                );
                return;
            }

            this.#queue.shift();
        }

        this.#queue.push(value);
    }

    cancel(): void {
        this.#end();
    }

    /** How many values are held for a reader which has not read them yet */
    get held(): number {
        return this.#queue.length;
    }

    /** Drops the values held, which a reader which has fallen behind will not read */
    discard(): void {
        this.#queue = [];
    }

    /** Lifts the bound on the values held, keeping those held already */
    unbound(): void {
        this.#options = { ...this.#options, capacity: undefined };
    }

    /** Ends the channel once the values it holds have been read */
    close(): void {
        if (this.#cancelled) return;
        this.#ending = { failed: false };
        this.#end();
    }

    /** Ends the channel with an error, given once the values it holds have been read */
    fail(error: unknown): void {
        if (this.#cancelled) return;
        this.#ending = { error, failed: true };
        this.#end();
    }

    /**
     * Ends the channel, settling every reader still waiting on it.
     */
    #end(): void {
        const waiters = this.#waiters;

        this.#cancelled = true;
        this.#waiters = [];
        this.#cleanup?.();

        // A reader waiting when the channel fails is given the error; any other ends
        const failure = this.#ending?.failed ? this.#ending : undefined;

        for (const [index, waiter] of waiters.entries()) {
            if (failure && index === 0) {
                this.#ending = { failed: false };
                waiter.reject(failure.error);
            } else {
                waiter.resolve({ value: undefined, done: true });
            }
        }
    }
}

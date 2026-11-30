type Waiter<T> = {
    resolve: (result: IteratorResult<T>) => void;
    reject: (error: unknown) => void;
};

import { SurrealError } from "../errors";

/**
 * What a bounded channel does with a value submitted while it is full: drop the oldest it holds to
 * make room, or stop accepting values and fail its iteration once what it holds has been read.
 */
export type ChannelOverflow = "drop-oldest" | "error";

/**
 * Options bounding the values a {@link ChannelIterator} holds for a reader which is slower than
 * the values are submitted.
 */
export interface ChannelOptions {
    /** The most values held at once. Without it, every value is held until it is read. */
    capacity?: number;
    /**
     * What to do with a value submitted while the channel holds `capacity` values: drop the oldest
     * to make room for it, or stop accepting values and end the iteration with the error returned
     * by `overflowError` once the values already held have been read.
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
    /**
     * Set when the channel was ended gracefully, by `close()` or `fail()`, or by an overflow: the
     * values it holds are still read, and then the iteration ends, with the error if there is one.
     */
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

    /**
     * Ends the channel once the values it holds have been read. Nothing submitted afterwards is
     * accepted.
     */
    close(): void {
        if (this.#cancelled) return;
        this.#ending = { failed: false };
        this.#end();
    }

    /**
     * Ends the channel with an error, which the reader is given once it has read the values the
     * channel holds. Nothing submitted afterwards is accepted.
     */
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

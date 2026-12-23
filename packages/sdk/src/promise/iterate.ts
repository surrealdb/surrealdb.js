/**
 * A stream of the client as an async iterable (decision 14).
 *
 * Each loop opens the stream in a scope of its own, a child of the scope that owns it, and pulls
 * from it one chunk at a time, so the reader sets the pace. The scope closes when the loop ends,
 * however it ends: the stream is done, it fails, the loop leaves early with `break`, `return` or
 * a throw, or the owning scope closes first. In that case a waiting or resumed pull rejects with
 * an `AbortError` unless it has a more specific failure. Interruption says nothing about delivery
 * of the original request. Closing runs the stream's finalizers, which stop a streamed query or
 * kill a live one.
 *
 * Each pull settles as a call of the facade does (`run.ts`): a typed failure rejects with the
 * same instance, an abort with the signal's reason. A `timeout` bounds the whole loop, from its
 * first pull, so that it means what `AbortSignal.timeout` would.
 */
import type * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Pull from "effect/Pull";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { CallOptions, Fallible, Runner } from "./run.ts";

/**
 * An async iterable whose type also names the typed failures a loop over it can throw. Each loop
 * runs the stream again from the start, in a scope of its own.
 */
export interface SurrealIterable<out A, out E> extends AsyncIterable<A>, Fallible<E> {}

/** One loop: its scope, the pull of its stream, and when it must end. */
interface Open<A, E> {
    readonly scope: Scope.Closeable;
    readonly pull: Effect.Effect<Arr.NonEmptyReadonlyArray<A> | undefined, E>;
    readonly deadline: Deadline | undefined;
}

/** A buffered row only needs a clock read, without starting a fiber for each row. */
interface Deadline {
    readonly clock: Clock.Clock;
    readonly at: number;
}

const deadlineOf = (timeout: CallOptions["timeout"]): Effect.Effect<Deadline | undefined> =>
    timeout === undefined
        ? Effect.succeed(undefined)
        : Effect.map(Clock.Clock, (clock) => ({
              clock,
              at: clock.currentTimeMillisUnsafe() + Duration.toMillis(timeout),
          }));

/** The iterable of a stream that needs `R`, run by `runner`, inside `runner`'s scope. */
export const iterate = <A, E>(
    runner: Runner,
    stream: Stream.Stream<A, E>,
    options?: CallOptions,
): SurrealIterable<A, E> => ({
    [Symbol.asyncIterator]: () => new Loop(runner, stream, options),
});

/** A loop that has already ended. */
export const ended = <A>(): AsyncIterator<A> => ({
    next: () => Promise.resolve(finished),
    return: () => Promise.resolve(finished),
});

/** The iterator of one loop. Its calls are served one at a time, in the order they were made. */
export class Loop<A, E> implements AsyncIterator<A> {
    #open: Open<A, E> | undefined;
    #buffer: ReadonlyArray<A> = [];
    #index = 0;
    #done = false;
    /** Set by `return`: a pull that its closing interrupts settles `done`, not rejected. */
    #returned = false;
    #ending: Promise<void> | undefined;
    #last: Promise<unknown> = Promise.resolve();

    constructor(
        private readonly runner: Runner,
        private readonly stream: Stream.Stream<A, E>,
        private readonly options: CallOptions | undefined,
        /** What else ends with the loop: a live query ends with the loop over its events. */
        private readonly onEnd: () => Promise<void> = () => Promise.resolve(),
    ) {}

    next(): Promise<IteratorResult<A, undefined>> {
        return this.#serial(() => this.#next());
    }

    /**
     * Ends the loop early: closes its scope and so stops the stream. The scope closes first, not
     * in turn, so a pull that waits is interrupted and its `next` settles `done`; only then does
     * `return` take its turn. Waiting behind that pull would wait for an element that may never
     * come.
     */
    return(): Promise<IteratorResult<A, undefined>> {
        this.#returned = true;
        const ending = this.#end();
        return this.#serial(() => ending.then(() => finished));
    }

    #serial<T>(task: () => T | Promise<T>): Promise<T> {
        const result = this.#last.then(task, task);
        this.#last = result.then(
            () => undefined,
            () => undefined,
        );
        return result;
    }

    // The serial queue already returns a Promise. A buffered row can settle it directly.
    #next(): IteratorResult<A, undefined> | Promise<IteratorResult<A, undefined>> {
        if (this.#done) return finished;
        const open = this.#open;
        if (open === undefined) {
            // The stream is opened under the call's own `requestTimeout`, which its requests
            // read as they are sent: the limit of an operation streamed, as of one awaited.
            const opening: CallOptions = {
                signal: this.options?.signal,
                requestTimeout: this.options?.requestTimeout,
            };
            return this.runner.run(this.#start(), opening).then(
                (started) => {
                    // `return` came while the loop was opening: close what was opened.
                    if (this.#done) return this.runner.release(started.scope).then(() => finished);
                    this.#open = started;
                    return this.#next();
                },
                (reason: unknown) => {
                    this.#done = true;
                    return this.#returned ? finished : Promise.reject(reason);
                },
            );
        }
        // A loop already open may have delivered rows. A local interruption cannot say
        // whether the request was sent. Preserve a transport's own failure below.
        if (this.options?.signal?.aborted) return this.#fail(this.options.signal.reason);
        if (this.runner.shared.closing || open.scope.state._tag === "Closed")
            return this.#fail(new DOMException("The call was interrupted.", "AbortError"));
        const { deadline } = open;
        const remaining =
            deadline === undefined
                ? undefined
                : deadline.at - deadline.clock.currentTimeMillisUnsafe();
        if (remaining !== undefined && remaining <= 0)
            return this.#fail(new DOMException("The call timed out.", "TimeoutError"));
        if (this.#index < this.#buffer.length) {
            const value = this.#buffer[this.#index] as A; // type assertion: the index was checked against the length on the line above
            this.#index += 1;
            return { done: false, value };
        }
        return this.runner.run(open.pull, this.#callOptions(remaining)).then(
            (chunk) => {
                if (chunk === undefined) return this.#end().then(() => finished);
                this.#buffer = chunk;
                this.#index = 0;
                return this.#next();
            },
            (reason: unknown) => this.#fail(reason),
        );
    }

    #fail(reason: unknown): Promise<IteratorReturnResult<undefined>> {
        return this.#end().then(() => (this.#returned ? finished : Promise.reject(reason)));
    }

    /**
     * Opens the loop's scope as a child of the runner's, and the pull of the stream inside it. A
     * pull does not settle by itself once its scope has closed, so each pull also waits for the
     * scope to close, and is interrupted when it does: the scope's owner closed under the loop.
     */
    #start(): Effect.Effect<Open<A, E>> {
        const stream = this.stream;
        const parent = this.runner.scope;
        const timeout = this.options?.timeout;
        return Effect.gen(function* () {
            const scope = yield* Scope.fork(parent, "sequential");
            const closed = yield* Deferred.make<void>();
            yield* Scope.addFinalizer(scope, Deferred.succeed(closed, undefined));
            const pull = yield* Scope.provide(scope)(Stream.toPull(stream));
            const deadline = yield* deadlineOf(timeout);
            return {
                scope,
                pull: Effect.raceFirst(
                    pull.pipe(Pull.catchDone(() => Effect.succeed(undefined))),
                    Effect.andThen(Deferred.await(closed), Effect.interrupt),
                ),
                deadline,
            };
        });
    }

    #callOptions(timeout: number | undefined): CallOptions {
        return { signal: this.options?.signal, timeout };
    }

    /** Closes the loop's scope once. It runs even after the client began to close. */
    #end(): Promise<void> {
        this.#done = true;
        this.#buffer = [];
        if (this.#ending === undefined) {
            const open = this.#open;
            this.#open = undefined;
            const closed =
                open === undefined || open.scope.state._tag === "Closed"
                    ? Promise.resolve()
                    : this.runner.release(open.scope);
            this.#ending = closed.then(this.onEnd);
        }
        return this.#ending;
    }
}

const finished: IteratorReturnResult<undefined> = Object.freeze({ done: true, value: undefined });

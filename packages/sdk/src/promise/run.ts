/**
 * How the facade runs an Effect of the client and settles a Promise from its exit (decision 14).
 *
 * Every call runs on the client's one `ManagedRuntime`, with the client's context provided. The
 * Promise settles from the call's `Exit`, read reason by reason, never from a squashed cause:
 *
 * 1. A typed failure rejects with the same error instance the client failed with, so `instanceof`
 *    the class the core exports and a check of `_tag` both work.
 * 2. An abort of the call's `signal` interrupts the call, and the Promise rejects with the
 *    signal's `reason`, as a `fetch` does.
 * 3. A `timeout` of the call interrupts it the same way, and the Promise rejects with a
 *    `DOMException` named `TimeoutError`, the reason `AbortSignal.timeout` gives. It abandons the
 *    call and does not undo it (decision 20). It is not `SurrealTimeoutError`, whose `sent` field
 *    only the connection machine can answer: that one is the client's `requestTimeout`.
 * 4. A defect, which the client does not mean to have, rejects with the defect itself.
 * 5. Any other interruption rejects with a `DOMException` named `AbortError`.
 */
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Fiber from "effect/Fiber";
import type * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import {
    type RequestTimeoutLimit,
    Surreal,
    SurrealAlreadyExistsError,
    SurrealAuthenticationError,
    SurrealAuthResolverError,
    SurrealCallTerminatedError,
    SurrealConfigurationError,
    SurrealConnectError,
    SurrealConnectionUnavailableError,
    SurrealDecodeError,
    SurrealEncodeError,
    SurrealEndpointTerminatedError,
    type SurrealError,
    SurrealExpressionError,
    SurrealHttpError,
    SurrealImportError,
    SurrealLiveClosedError,
    SurrealNotAllowedError,
    SurrealNotFoundError,
    SurrealProtocolError,
    SurrealQueryError,
    SurrealSerializationError,
    SurrealServerConnectionError,
    SurrealServerInternalError,
    SurrealThrownError,
    SurrealTimeoutError,
    SurrealTransactionOutcomeUnknownError,
    SurrealUnsuccessfulApiError,
    SurrealUnsupportedFeatureError,
    SurrealUnsupportedVersionError,
    SurrealUsageError,
    SurrealValidationError,
} from "surrealdb";

/** What every method of the facade takes beside its own options. */
export interface CallOptions {
    /**
     * Abandons the call when aborted, and the Promise rejects with the signal's `reason`. The
     * server may still carry out a call that was written (decision 20).
     */
    readonly signal?: AbortSignal | undefined;
    /**
     * Abandons the call when this much time has passed, and the Promise rejects with a
     * `DOMException` named `TimeoutError`. A number is milliseconds. The client's own
     * `requestTimeout`, which fails with `SurrealTimeoutError` and says whether the call was sent,
     * is set on its layer.
     */
    readonly timeout?: Duration.Input | undefined;
    /**
     * Replaces the client's `requestTimeout` for this call, as 2.2.2's `requestTimeout()` of a
     * builder did: a longer limit, or `"none"` to wait without one. It is the core's
     * `Surreal.withRequestTimeout`, so a call that runs out of it fails with
     * `SurrealTimeoutError` and says whether it was sent. `timeout` still shortens.
     */
    readonly requestTimeout?: RequestTimeoutLimit | undefined;
}

declare const FailuresTypeId: unique symbol;

/**
 * A native `Promise` whose type also names the typed failures it can reject with. The key is a
 * type only, and optional, so any `Promise<A>` is one: nothing is added to the object.
 *
 * `E` is exactly the error union of the client's operation, so `Failures<typeof p>` can be
 * handled with an exhaustive `switch` on `_tag`. A Promise can still reject with an abort's
 * reason, a timeout's `DOMException`, or a defect, which no type can name; `catch` sees
 * `unknown`, and `isSurrealError` narrows it.
 */
export interface SurrealPromise<out A, out E> extends Promise<A>, Fallible<E> {}

/** What names the typed failures of a Promise or an iterable of the facade, as a type only. */
export interface Fallible<out E> {
    readonly [FailuresTypeId]?: (_: never) => E;
}

/** The typed failures a Promise or an iterable of the facade can reject with. */
export type Failures<P> = P extends Fallible<infer E> ? E : never;

/** The tag of every error. The `satisfies` clause rejects the table unless it names each tag once. */
const errorClasses = {
    SurrealConnectError,
    SurrealUnsupportedVersionError,
    SurrealConnectionUnavailableError,
    SurrealUnsupportedFeatureError,
    SurrealUsageError,
    SurrealEncodeError,
    SurrealAuthResolverError,
    SurrealTimeoutError,
    SurrealCallTerminatedError,
    SurrealEndpointTerminatedError,
    SurrealImportError,
    SurrealTransactionOutcomeUnknownError,
    SurrealProtocolError,
    SurrealHttpError,
    SurrealAuthenticationError,
    SurrealDecodeError,
    SurrealLiveClosedError,
    SurrealUnsuccessfulApiError,
    SurrealValidationError,
    SurrealConfigurationError,
    SurrealThrownError,
    SurrealQueryError,
    SurrealSerializationError,
    SurrealNotAllowedError,
    SurrealNotFoundError,
    SurrealAlreadyExistsError,
    SurrealServerConnectionError,
    SurrealServerInternalError,
    SurrealExpressionError,
} as const satisfies {
    readonly [Tag in SurrealError["_tag"]]: abstract new (
        ...args: never
    ) => { readonly _tag: Tag };
};

/**
 * One of the client's errors, as run time knows it: a timeout's `sent` is a `boolean` here, and
 * `deliveryOf` reads it.
 */
export type AnySurrealError = SurrealError | SurrealTimeoutError;

const classes: ReadonlyArray<abstract new (...args: never) => AnySurrealError> =
    Object.values(errorClasses);

/**
 * True when a value is one of the client's errors: an instance of a class the core exports. A
 * look-alike object with a `_tag` is not one.
 */
export const isSurrealError = (value: unknown): value is AnySurrealError =>
    classes.some((errorClass) => value instanceof errorClass);

/** A rejection of the caller's own Promise, carried through the client's error channel. */
export class Thrown {
    constructor(readonly thrown: unknown) {}
}

/** The facade's own timeout, carried through the error channel until the Promise settles. */
class TimedOut {}

/** Rejects a call that never ran. */
export const rejected = <A, E>(reason: unknown): SurrealPromise<A, E> => Promise.reject(reason);

/** The reason a Promise rejects with, read from the cause in the order the module states. */
export const rejection = (
    cause: Cause.Cause<unknown>,
    signal: AbortSignal | undefined,
): unknown => {
    const failure = Cause.findErrorOption(cause);
    if (Option.isSome(failure)) {
        const error = failure.value;
        if (error instanceof TimedOut)
            return new DOMException("The call timed out.", "TimeoutError");
        if (error instanceof Thrown) return error.thrown;
        return error;
    }
    if (signal?.aborted === true) return signal.reason;
    for (const reason of cause.reasons) {
        if (Cause.isDieReason(reason)) return reason.defect;
    }
    return new DOMException("The call was interrupted.", "AbortError");
};

/** Bounds an effect by the call's `timeout`, through the runtime's clock. */
export const bounded = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    timeout: Duration.Input | undefined,
): Effect.Effect<A, E | TimedOut, R> =>
    timeout === undefined
        ? effect
        : Effect.timeoutOrElse(effect, {
              duration: timeout,
              orElse: () => Effect.fail(new TimedOut()),
          });

/** Carries the call's own `requestTimeout`, read by its name, to the core. */
const limited = <A, E>(
    effect: Effect.Effect<A, E>,
    limit: RequestTimeoutLimit | undefined,
): Effect.Effect<A, E> =>
    limit === undefined ? effect : Surreal.withRequestTimeout(limit)(effect);

/** What every runner of one client shares: the runtime, the calls in flight and whether it closes. */
export class Shared {
    /** The root fiber of every call in flight, so that closing can wait for each to settle. */
    readonly inflight = new Set<Fiber.Fiber<unknown, unknown>>();
    #closing = false;

    constructor(readonly runtime: ManagedRuntime.ManagedRuntime<never, never>) {}

    get closing(): boolean {
        return this.#closing;
    }

    /** From now on every call rejects at once. It cannot be undone. */
    close(): void {
        this.#closing = true;
    }
}

/**
 * The facade's one boundary of services. Its public types admit a call only when the client's
 * layer provided everything the call needs: a capability (`Gate`), the services of a decoder or
 * of a statement's hooks (`Within`), and a program's own (`runEffect`). So the context every
 * runner holds, which is what that layer built, has what the effect needs, and its requirements
 * are taken as met here and nowhere else.
 */
export const provided = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E> =>
    effect as Effect.Effect<A, E>; // type assertion: the facade's types admit the call only when the layer provided `R`, as above

/** The same boundary, for a stream. */
export const providedStream = <A, E, R>(stream: Stream.Stream<A, E, R>): Stream.Stream<A, E> =>
    stream as Stream.Stream<A, E>; // type assertion: the facade's types admit the stream only when the layer provided `R`, as for `provided`

/**
 * Runs effects with the context the client's layer built, inside a scope that the client's scope
 * owns: streams and live queries opened through this runner end when it closes.
 */
export class Runner {
    constructor(
        readonly shared: Shared,
        readonly context: Context.Context<never>,
        readonly scope: Scope.Scope,
    ) {}

    /** The same runner, for streams and queries that end with `scope`. */
    within(scope: Scope.Scope): Runner {
        return new Runner(this.shared, this.context, scope);
    }

    /** The same runner, with the context of a transaction's body, which holds its transaction. */
    with(context: Context.Context<never>): Runner {
        return new Runner(this.shared, Context.merge(this.context, context), this.scope);
    }

    /**
     * Runs one call. After the client began to close, it rejects at once with
     * `SurrealConnectionUnavailableError`, whose `reason` is `closed`: nothing was sent.
     */
    run<A, E>(effect: Effect.Effect<A, E>, options?: CallOptions): SurrealPromise<A, E> {
        if (this.shared.closing) {
            return rejected(new SurrealConnectionUnavailableError({ reason: "closed" }));
        }
        return this.settle(effect, options);
    }

    /** Runs a call even while the client closes. */
    settle<A, E>(effect: Effect.Effect<A, E>, options?: CallOptions): SurrealPromise<A, E> {
        return settle(this.shared, Effect.provideContext(effect, this.context), options);
    }

    /**
     * Closes a scope of this client: the end of a loop, a live query or a session. It never
     * rejects. Once the client has closed, its runtime is gone and so is every scope it owned,
     * so there is nothing left to close.
     */
    release(scope: Scope.Closeable): Promise<void> {
        return this.settle(Scope.close(scope, Exit.void)).then(
            () => undefined,
            () => undefined,
        );
    }
}

/** Runs an effect on the runtime and settles a Promise from its exit, in the order stated above. */
export const settle = <A, E>(
    shared: Shared,
    effect: Effect.Effect<A, E>,
    options?: CallOptions,
): SurrealPromise<A, E> => {
    const signal = options?.signal;
    if (signal?.aborted === true) return rejected(signal.reason);
    const inflight = shared.inflight;
    let root: Fiber.Fiber<unknown, unknown> | undefined;
    return shared.runtime
        .runPromiseExit(bounded(limited(effect, options?.requestTimeout), options?.timeout), {
            signal,
            onFiberStart: (fiber) => {
                if (root !== undefined) return;
                root = fiber;
                inflight.add(fiber);
            },
        })
        .then((exit) => {
            if (root !== undefined) inflight.delete(root);
            return Exit.isSuccess(exit)
                ? exit.value
                : Promise.reject(rejection(exit.cause, signal));
        });
};

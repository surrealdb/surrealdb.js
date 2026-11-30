import { abortScope } from "./abort";

/**
 * How a request waits for the connection: the signal to wait with, the deadline the request after
 * the wait is held to, and the means to let go of the wait's timer.
 */
export interface ConnectionWait {
    readonly signal: AbortSignal | undefined;
    /** When the request must be answered by, or `undefined` when it gets the whole limit */
    readonly deadline: number | undefined;
    dispose(): void;
    /**
     * Marks a failure of the wait as never sent, when it is the wait's own timeout: nothing had been
     * written yet. The caller's own reason is left alone, as it may be shared with other calls.
     */
    unsent(error: unknown): unknown;
}

/**
 * Says on a timeout of the wait for the connection that its request was never sent, as a
 * `CallTerminatedError` does with `sent`.
 */
function markUnsent(error: unknown, signal: AbortSignal | undefined): unknown {
    if (
        typeof error === "object" &&
        error !== null &&
        error !== signal?.reason &&
        (error as { name?: unknown }).name === "TimeoutError"
    ) {
        Object.defineProperty(error, "sent", { value: false, enumerable: true });
    }

    return error;
}

/**
 * Plan the wait for the connection.
 *
 * A connection which counts the wait towards the request timeout bounds it by the timeout, and the
 * deadline it sets holds the request after it to what remains. A deadline given by the caller, set
 * by an earlier wait for the same call, is kept rather than started again, so a call never spends
 * its limit twice. Otherwise the wait is bounded by the signal alone, and the request gets the
 * whole limit, as it does by default.
 *
 * @param connection The connection, for whether it counts the wait
 * @param signal The signal of the call
 * @param timeout The request timeout of the call, if any
 * @param deadline A deadline already set for the call
 */
export function connectionWait(
    connection: { readonly requestTimeoutIncludesWait: boolean },
    signal: AbortSignal | undefined,
    timeout: number | undefined,
    deadline?: number,
): ConnectionWait {
    const unsent = (error: unknown) => markUnsent(error, signal);

    if (deadline !== undefined) {
        const scope = abortScope(signal ? [signal] : [], Math.max(1, deadline - Date.now()));
        return { signal: scope.signal, deadline, dispose: scope.dispose, unsent };
    }

    if (!timeout || !connection.requestTimeoutIncludesWait) {
        return { signal, deadline: undefined, dispose: () => {}, unsent };
    }

    const scope = abortScope(signal ? [signal] : [], timeout);
    return { signal: scope.signal, deadline: Date.now() + timeout, dispose: scope.dispose, unsent };
}

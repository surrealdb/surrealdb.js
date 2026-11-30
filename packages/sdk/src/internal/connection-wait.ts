import { abortScope, createNamedError, raceAbort } from "./abort";

/** What {@link awaitConnection} needs of a connection */
export interface Awaitable {
    readonly requestTimeoutIncludesWait: boolean;
    ready(): Promise<void>;
}

/** The `TimeoutError` of a wait for the connection, whose request was never sent */
function unsentTimeout(): Error {
    return Object.assign(createNamedError("The operation timed out.", "TimeoutError"), {
        sent: false,
    });
}

/**
 * Wait for the connection, and return the deadline the request after the wait is held to.
 *
 * The wait is bounded by `timeout` when the connection counts it towards the request timeout, or
 * by an earlier `deadline` of the same call, which is kept so a call never spends its limit twice.
 * Otherwise it is bounded by the signal alone, and `undefined` gives the request the whole limit.
 *
 * @param connection The connection to wait for
 * @param signal The signal of the call
 * @param timeout The request timeout of the call, if any
 * @param deadline A deadline already set for the call
 */
export async function awaitConnection(
    connection: Awaitable,
    signal: AbortSignal | undefined,
    timeout: number | undefined,
    deadline?: number,
): Promise<number | undefined> {
    const until =
        deadline ??
        (timeout && connection.requestTimeoutIncludesWait ? Date.now() + timeout : undefined);

    if (until === undefined) {
        await raceAbort(connection.ready(), signal);
        return undefined;
    }

    const scope = abortScope([signal], Math.max(1, until - Date.now()), unsentTimeout);

    try {
        await raceAbort(connection.ready(), scope.signal);
    } finally {
        scope.dispose();
    }

    return until;
}

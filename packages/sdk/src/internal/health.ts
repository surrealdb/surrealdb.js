/**
 * The server's `/health` endpoint, asked with no credential, as 2.2.2's `requestHealthEndpoint`
 * asks it over HTTP and over WebSocket alike (`engine/rpc.ts:209-226`, `engine/http.ts:128`,
 * `engine/websocket.ts:283`). The server answers 200 when its datastore can be reached, and an
 * error otherwise.
 */
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { SurrealCallTerminatedError, SurrealHttpError, SurrealTimeoutError } from "../errors.ts";

/** The `fetch` a transport calls: the global one's shape, over a `URL`. */
export type Fetch = (input: URL, init: RequestInit) => ReturnType<typeof globalThis.fetch>;

/** What the health check can fail with: the request, or the server's answer that it is unwell. */
export type HealthError =
    | SurrealCallTerminatedError
    | SurrealHttpError
    | SurrealTimeoutError<true>
    | SurrealTimeoutError<false>;

/** The error of a request that failed below HTTP. It may have reached the server. */
const lost = () => new SurrealCallTerminatedError({ method: "ping", reason: "disconnected" });

/**
 * Asks `endpoint` with `GET`. Interrupting it aborts the `fetch`. With a `timeout`, the request and
 * the read of its body are under it, as every other call is (N06): a server that never answers
 * fails it with `SurrealTimeoutError`, its `fetch` aborted.
 */
export const askHealth = (
    fetch: Fetch,
    endpoint: URL,
    headers: HeadersInit,
    timeout?: Duration.Input,
): Effect.Effect<void, HealthError> => {
    // Set when `fetch` is called: from then on the request may have reached the server.
    let started = false;
    const ask = Effect.gen(function* () {
        const response = yield* Effect.tryPromise({
            try: (signal) => {
                started = true;
                return fetch(endpoint, { method: "GET", headers, signal });
            },
            catch: lost,
        });
        if (response.status !== 200) {
            const body = yield* Effect.tryPromise({ try: () => response.text(), catch: lost });
            const statusText = response.statusText;
            return yield* Effect.fail(
                new SurrealHttpError({
                    status: response.status,
                    ...(statusText === "" ? {} : { statusText }),
                    body,
                }),
            );
        }
        // Nobody reads the body of a healthy answer; it is let go of.
        yield* Effect.ignore(Effect.tryPromise(() => response.arrayBuffer()));
    });
    return timeout === undefined
        ? ask
        : Effect.timeoutOrElse(ask, {
              duration: timeout,
              orElse: () =>
                  Effect.fail(
                      started
                          ? new SurrealTimeoutError({ sent: true })
                          : new SurrealTimeoutError({ sent: false }),
                  ),
          });
};

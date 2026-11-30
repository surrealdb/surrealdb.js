import type { Uuid } from "@surrealdb/sqon";
import type { ConnectionController } from "../controller";
import { type AbortOptions, addSignal, assertTimeout } from "../internal/abort";
import { assertCredential } from "../internal/auth-provider";
import { DispatchedPromise } from "../internal/dispatched-promise";
import type { MaybeJsonify } from "../internal/maybe-jsonify";
import type { AuthOrToken, Session } from "../types";
import { BoundQuery } from "../utils";
import type { Frame } from "../utils/frame";
import { Query } from "./query";

interface AuthOptions extends AbortOptions {
    transaction: Uuid | undefined;
    session: Session;
    credential?: AuthOrToken;
    json: boolean;
}

/**
 * A configurable `Promise` for retrieving auth information from a SurrealDB instance.
 */
export class AuthPromise<T, J extends boolean = false> extends DispatchedPromise<
    MaybeJsonify<T, J>
> {
    /** The operation this builder performs, a name which does not change across releases */
    readonly operation = "auth";

    #connection: ConnectionController;
    #options: AuthOptions;

    constructor(connection: ConnectionController, options: AuthOptions) {
        super();
        this.#connection = connection;
        this.#options = options;
    }

    /**
     * Configure the query to return the result as a
     * JSON-compatible structure.
     *
     * This is useful when query results need to be serialized. Keep in mind
     * that your responses will lose SurrealDB type information.
     */
    json(): AuthPromise<T, true> {
        return new AuthPromise(this.#connection, {
            ...this.#options,
            json: true,
        });
    }

    /**
     * Run this call as a different identity than the one of the session, for this call only.
     * The session is neither used nor changed. Supported by engines which present credentials
     * with every request, such as HTTP, and rejected with an `UnsupportedFeatureError` by
     * the others.
     *
     * @see {@link Query.as} for details.
     *
     * @param credential An access token or authentication details to run this call as
     * @returns A new `AuthPromise` which runs as the provided identity.
     */
    as(credential: AuthOrToken): AuthPromise<T, J> {
        assertCredential(credential);

        return new AuthPromise<T, J>(this.#connection, {
            ...this.#options,
            credential,
        });
    }

    /**
     * Configure the query to be abandoned when a signal aborts.
     *
     * If the signal has already aborted, the query is not sent and fails straight away. If it aborts
     * later, the query stops waiting for the server and fails with the `reason` of the signal, as it
     * is: an `AbortError`, or the `TimeoutError` of `AbortSignal.timeout()`. This holds for awaiting
     * the query as well as for `.stream()`, which ends its iteration with the reason.
     *
     * Aborting means "stop waiting", and nothing more. The server may keep executing the query, and
     * **a write which was sent before the signal aborted may or may not have been applied**.
     *
     * Can be called more than once, and in addition to a signal inherited from `withSignal()`: the
     * query is abandoned when any of them aborts. See {@link Query.signal}.
     *
     * @example
     * ```ts
     * const result = await db.auth().signal(request.signal);
     * ```
     *
     * @param signal The signal which abandons the query. Without one, nothing changes.
     */
    signal(signal: AbortSignal | undefined): AuthPromise<T, J> {
        return new AuthPromise<T, J>(this.#connection, {
            ...this.#options,
            signals: addSignal(this.#options.signals, signal),
        });
    }

    /**
     * Configure how long to wait for the server to answer the query, in milliseconds, before giving
     * up on it with a `TimeoutError`. Overrides the `requestTimeout` of the connection for this
     * query, so it can also allow a query longer than that default, or `0` to wait without limit.
     *
     * This is a limit on the client, and not the `TIMEOUT` clause which the server enforces and
     * which is set with `.timeout()`. The server is not told the client has given up, so **a write
     * which timed out may or may not have been applied**. See {@link Query.requestTimeout}.
     *
     * @param milliseconds The time to wait for an answer, or `0` for no limit.
     */
    requestTimeout(milliseconds: number): AuthPromise<T, J> {
        assertTimeout(milliseconds, "requestTimeout");

        return new AuthPromise<T, J>(this.#connection, {
            ...this.#options,
            requestTimeout: milliseconds,
        });
    }

    /**
     * Compile this qurery into a BoundQuery
     */
    compile(): BoundQuery<[T]> {
        return this.#build().inner;
    }

    /**
     * Stream the results of the query as they are received.
     *
     * @returns An async iterable of query frames.
     */
    async *stream(): AsyncIterable<Frame<T, J>> {
        const query = this.#build().stream<T>();

        for await (const frame of query) {
            yield frame;
        }
    }

    protected async dispatch(): Promise<MaybeJsonify<T, J>> {
        const [result] = await this.#build().collect();
        return result;
    }

    #build(): Query<[T], J> {
        const { transaction, session, json } = this.#options;

        return new Query(this.#connection, {
            credential: this.#options.credential,
            query: new BoundQuery("SELECT * FROM ONLY $auth"),
            transaction,
            session,
            json,
            signals: this.#options.signals,
            requestTimeout: this.#options.requestTimeout,
        });
    }
}

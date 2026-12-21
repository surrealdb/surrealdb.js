/**
 * Type tests of the facade's disposal members, as a consumer whose `lib` does not list
 * `esnext.disposable` sees them. Nothing here runs.
 *
 * The facade's declarations carry no `/// <reference lib>` directive: JSR does not publish one.
 * The global `AsyncDisposable` and `Symbol.asyncDispose` reach the consumer through Effect's own
 * declarations, which the facade's declarations import. This program's `lib` is `es2023` and
 * `dom`, and no file of it names the disposable lib, so each line below fails to compile if they
 * stop reaching it, or if the client, a session handle or a live subscription stops being
 * `AsyncDisposable`.
 */
import type { Capability } from "@surrealdb/effect";
import type {
    LiveSubscription,
    PromiseClient,
    PromiseSessionHandle,
} from "@surrealdb/effect/promise";

declare const client: PromiseClient<Capability.All>;
declare const session: PromiseSessionHandle<Capability.All>;
declare const live: LiveSubscription<number>;

export const disposables: ReadonlyArray<AsyncDisposable> = [client, session, live];

export const disposed: ReadonlyArray<PromiseLike<void>> = [
    client[Symbol.asyncDispose](),
    session[Symbol.asyncDispose](),
    live[Symbol.asyncDispose](),
];

export async function scoped(): Promise<void> {
    await using owned = client;
    await using handle = session;
    await using events = live;
    void [owned, handle, events];
}

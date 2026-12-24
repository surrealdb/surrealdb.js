/**
 * The session view a transport keeps (N03): a ledger of the sessions it carried calls for, told of
 * each call as it ends, and watched (ruling 4). The WebSocket and HTTP transports keep their own
 * ledger with `watchedLedger`, which also plans their restores; a transport that restores nothing,
 * an embedded engine or a test's transport, keeps one with `sessionLedger`, so that every
 * transport answers `session` from what it carried.
 */
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import type { SessionId } from "../Brand.ts";
import { deliveryOf, type SurrealError, type SurrealTimeoutError } from "../errors.ts";
import type {
    Call,
    CredentialsProvider,
    SessionView,
    Subscribable,
} from "../transport/Transport.ts";
import { type CopyValue, type Delivered, type Ledger, makeLedger } from "./sessions.ts";

/** How a call ended, as far as its effect on its session goes. */
export const deliveredOf = <E extends SurrealError | SurrealTimeoutError>(
    exit: Exit.Exit<unknown, E>,
): Delivered => {
    if (Exit.isSuccess(exit)) return { kind: "answered", value: exit.value };
    const found = Exit.findErrorOption(exit);
    // Interrupted or a defect: the call may have been written.
    if (found._tag === "None") return { kind: "unknown" };
    switch (deliveryOf(found.value)) {
        case "outcome-unknown":
            return { kind: "unknown" };
        case "answered":
        case "never-sent":
            return { kind: "refused" };
    }
};

/** A ledger, and the transport's `session` over it. */
export interface WatchedLedger {
    readonly ledger: Ledger;
    readonly session: (session: SessionId | undefined) => Subscribable<SessionView | undefined>;
}

/**
 * A ledger whose views can be watched. Each change of the ledger publishes a revision; a watcher
 * reads the view again at each, the latest first, so it misses no change made after it began.
 */
export const watchedLedger = (copy: CopyValue): Effect.Effect<WatchedLedger> =>
    Effect.map(PubSub.unbounded<number>({ replay: 1 }), (revisions) => {
        let revision = 0;
        PubSub.publishUnsafe(revisions, revision);
        const ledger = makeLedger(copy, () => {
            revision += 1;
            PubSub.publishUnsafe(revisions, revision);
        });
        const session = (key: SessionId | undefined): Subscribable<SessionView | undefined> => {
            const current = Effect.sync(() => ledger.view(key));
            return Object.freeze({
                current,
                changes: Stream.mapEffect(Stream.fromPubSub(revisions), () => current),
            });
        };
        return { ledger, session };
    });

/** The session view of a transport, and what keeps it. */
export interface SessionLedger {
    /** The call, told to the ledger as it ends. Its outcome is unchanged. */
    readonly observe: <A, E extends SurrealError | SurrealTimeoutError, R>(
        call: Call,
        request: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** The transport's `session`. */
    readonly session: (session: SessionId | undefined) => Subscribable<SessionView | undefined>;
    /** The transport's `credentials`. */
    readonly credentials: (
        session: SessionId | undefined,
        provider: CredentialsProvider | undefined,
    ) => Effect.Effect<void>;
}

/** A new ledger, whose variables are copied with `copy`, the transport's own `copy`. */
export const sessionLedger = (copy: CopyValue): Effect.Effect<SessionLedger> =>
    Effect.map(watchedLedger(copy), ({ ledger, session }) =>
        Object.freeze({
            observe: <A, E extends SurrealError | SurrealTimeoutError, R>(
                call: Call,
                request: Effect.Effect<A, E, R>,
            ) =>
                Effect.onExit(request, (exit) =>
                    Effect.sync(() =>
                        ledger.observe(
                            {
                                method: call.method,
                                params: call.params,
                                ...(call.session === undefined ? {} : { session: call.session }),
                            },
                            deliveredOf(exit),
                        ),
                    ),
                ),
            session,
            credentials: (key: SessionId | undefined, provider: CredentialsProvider | undefined) =>
                Effect.sync(() => ledger.provide(key, provider)),
        }),
    );

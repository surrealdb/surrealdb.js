/**
 * The renewal of a session's authentication before its access token expires: 2.2.2's
 * `expiryMargin` and `invalidateOnExpiry` (`controller/index.ts:1040-1200`). The transport holds
 * what a session is (N03); the client watches its tokens there, and `margin` before the access
 * token expires it authenticates the session again, in the order of decision 24: with the
 * session's credentials provider, then with its refresh token. When neither is there, or with
 * `invalidateOnExpiry`, the session is invalidated, as 2.2.2's was.
 *
 * A renewal that fails is tried again, backing off, for as long as the token is valid; then the
 * session is invalidated and the failure logged. A new token, from a renewal, a restore or the
 * caller's own sign-in, replaces the wait for the last one. Every fiber is in the session's scope.
 */
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { AccessToken } from "../Brand.ts";
import type {
    SignInFailure,
    SurrealAuthResolverError,
    SurrealUnsupportedFeatureError,
} from "../errors.ts";
import type { Credentials, Session, Tokens } from "../Session.ts";
import type { CredentialsProvider, SessionView, Subscribable } from "../transport/Transport.ts";
import { EXPIRY_MARGIN, expiryOf, renewalDelay } from "./tokens.ts";

/** How sessions are renewed: the client's `expiryMargin` and `invalidateOnExpiry`. */
export interface RenewalOptions {
    readonly expiryMargin?: Duration.Input | undefined;
    readonly invalidateOnExpiry?: boolean | undefined;
}

/** Why a renewal before expiry failed: the provider, the sign-in or the refresh. */
export type RenewalCause =
    | SignInFailure
    | SurrealAuthResolverError
    | SurrealUnsupportedFeatureError;

/** What a renewal needs of one session. */
export interface Renewable {
    /** The session's own calls: its tokens to watch, its refresh and its invalidation. */
    readonly session: Pick<Session, "tokens" | "refresh" | "invalidate">;
    /**
     * How the renewal authenticates the session with what its provider gave: refused at write
     * time once the caller has changed who the session is since `identities` was read.
     */
    readonly renewal: {
        readonly identities: Effect.Effect<number>;
        readonly superseded: (identities: number) => Effect.Effect<boolean>;
        readonly signin: (
            credentials: Credentials,
            identities: number,
        ) => Effect.Effect<Tokens, SignInFailure>;
        readonly authenticate: (
            token: AccessToken,
            identities: number,
        ) => Effect.Effect<void, SignInFailure>;
    };
    /** What the transport holds of the session. */
    readonly view: Subscribable<SessionView | undefined>;
    /**
     * Reports a renewal that failed, when it first failed and again when the session was
     * invalidated for it: 2.2.2's `error` event for a renewal (ruling 4).
     */
    readonly report: (cause: RenewalCause) => Effect.Effect<void>;
    /** Hands the provider to the transport again, so the session stays the provider's. */
    readonly handOver: (provider: CredentialsProvider) => Effect.Effect<void>;
}

const same = (a: AccessToken | undefined, b: AccessToken | undefined): boolean =>
    a !== undefined && b !== undefined && Redacted.value(a) === Redacted.value(b);

/** The margin in seconds. */
const marginOf = (options: RenewalOptions): number =>
    options.expiryMargin === undefined
        ? EXPIRY_MARGIN
        : Duration.toMillis(options.expiryMargin) / 1000;

/**
 * One renewal of the session that holds `held`: true when the session was authenticated again,
 * false when there was no way to. It fails as the way it tried failed.
 */
const attempt = (target: Renewable, held: AccessToken) =>
    Effect.gen(function* () {
        // Read before the view, so that a call of the caller's made after it refuses the renewal.
        const identities = yield* target.renewal.identities;
        const view = yield* target.view.current;
        // Another token since: the renewal of that one is already waiting.
        if (!same(view?.access, held)) return true;
        const provider = view?.provider;
        if (provider !== undefined) {
            const provided = yield* provider;
            if (provided === undefined) return false;
            // The caller may have changed who the session is while the provider was answering:
            // the session is then the caller's, and the renewal of its token is already waiting.
            const asked = yield* target.view.current;
            if (!same(asked?.access, held) || asked?.provider !== provider) return true;
            const renewed = Redacted.isRedacted(provided)
                ? Effect.as(target.renewal.authenticate(provided, identities), provided)
                : Effect.map(
                      target.renewal.signin(provided, identities),
                      (tokens) => tokens.access,
                  );
            // Refused at write time, or failed, once the caller changed it before it was written.
            const token = yield* Effect.catch(renewed, (error) =>
                Effect.flatMap(target.renewal.superseded(identities), (superseded) =>
                    superseded ? Effect.succeed(undefined) : Effect.fail(error),
                ),
            );
            if (token === undefined) return true;
            // The session stays the provider's, unless the caller authenticated it meanwhile.
            const now = yield* target.view.current;
            if (same(now?.access, token)) yield* target.handOver(provider);
            return true;
        }
        const refresh = view?.refresh;
        if (refresh === undefined) return false;
        yield* target.session.refresh({ access: held, refresh });
        return true;
    });

/** Renews the session that holds `tokens` when its time comes; forked, so a new token waits. */
const renewal = (
    target: Renewable,
    options: RenewalOptions,
    scope: Scope.Scope,
    tokens: Tokens | undefined,
) =>
    Effect.gen(function* () {
        if (tokens === undefined) return;
        const exp = expiryOf(tokens.access);
        // A token with no expiry is not renewed, as in 2.2.2.
        if (exp === undefined) return;
        const now = yield* Clock.currentTimeMillis;
        const remaining = Math.max(exp - Math.floor(now / 1000), 0);
        yield* Effect.sleep(Duration.seconds(renewalDelay(remaining, marginOf(options))));
        // The renewal is not the wait's: a token it installs starts the next wait, and must not
        // interrupt the renewal that installed it.
        yield* Effect.forkIn(renew(target, options, tokens.access, exp), scope);
    });

const renew = (target: Renewable, options: RenewalOptions, held: AccessToken, exp: number) =>
    Effect.gen(function* () {
        const giveUp = Effect.gen(function* () {
            const view = yield* target.view.current;
            if (same(view?.access, held)) yield* Effect.ignore(target.session.invalidate);
        });
        if (options.invalidateOnExpiry === true) return yield* giveUp;
        let failure: RenewalCause | undefined;
        const tried = Effect.tapError(attempt(target, held), (error: RenewalCause) =>
            Effect.suspend(() => {
                const first = failure === undefined;
                failure = error;
                return first ? target.report(error) : Effect.void;
            }),
        );
        let done = yield* Effect.option(tried);
        if (!Option.isSome(done)) {
            const now = yield* Clock.currentTimeMillis;
            const left = exp * 1000 - now;
            if (left > 0) {
                // Again a second after, then two, four and so on, until the token expires.
                const retried = yield* Effect.timeoutOption(
                    Effect.andThen(
                        Effect.sleep("1 second"),
                        Effect.retry(tried, Schedule.exponential("2 seconds")),
                    ),
                    Duration.millis(left),
                );
                if (Option.isSome(retried)) done = retried;
            }
        }
        if (Option.isSome(done) && done.value) return;
        yield* giveUp;
        if (failure !== undefined) {
            yield* target.report(failure);
            yield* Effect.logWarning(
                "surrealdb: a session could not be renewed before its token expired, and was invalidated",
                failure,
            );
        }
    });

/** Watches a session's tokens for as long as the scope is open, and renews each in time. */
export const renewing = (target: Renewable, options: RenewalOptions) =>
    Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const waiting = yield* FiberHandle.make<void, never>();
        yield* Effect.forkIn(
            Stream.runForEach(target.session.tokens.changes, (tokens) =>
                FiberHandle.run(waiting, renewal(target, options, scope, tokens)),
            ),
            scope,
            { startImmediately: true },
        );
    });

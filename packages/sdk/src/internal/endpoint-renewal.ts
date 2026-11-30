/**
 * A request to an endpoint whose token the server refused with 401, sent once more with a token
 * renewed through the session's credentials provider, as 2.2.2's `fetchSurreal` sends it
 * (`internal/http.ts:271-288`) from a WebSocket connection as from an HTTP one: a 401 of an import
 * or an export comes before the server runs anything. An API's own 401 (`ownAnswer`) is its
 * answer: its handler ran, so it is never sent again, as 2.2.2 never resent an API call. A body
 * that is a stream is never sent again, since what was read of it cannot be. The request, the
 * renewal and the resend share one deadline, set when the request starts, and a provider or a
 * sign-in that fails leaves the 401 as the answer. The HTTP transport has its own, which shares a
 * renewal between the calls that were refused together.
 *
 * Over WebSocket the renewal authenticates the session on the socket too, as the transport's own
 * call, not the caller's: the session stays the provider's (decision 24).
 */
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import type { AccessToken } from "../Brand.ts";
import type { SurrealHttpError } from "../errors.ts";
import type {
    EndpointAnswer,
    EndpointFailure,
    EndpointRequest,
    Restored,
    SessionView,
} from "../transport/Transport.ts";
import type { CallError, RpcRequest } from "./calls.ts";
import { type Ledger, type Provider, providedCall, type Tokens, tokensOf } from "./sessions.ts";

/** What the renewal needs of a transport. */
export interface RenewalSite {
    /** One request to an endpoint, as the transport asks it. */
    readonly ask: (request: EndpointRequest) => Effect.Effect<EndpointAnswer, EndpointFailure>;
    readonly ledger: Pick<Ledger, "view" | "providerOf" | "authenticated">;
    /**
     * Sends a call that authenticates the session, as the transport's own. It is refused, unsent,
     * when `mayWrite` is false as it is about to be written.
     */
    readonly authenticate: (
        call: RpcRequest,
        mayWrite: () => boolean,
    ) => Effect.Effect<unknown, CallError | "superseded">;
    /** Told of a session renewed, as a restore is told. */
    readonly renewed: (report: Restored) => void;
    /** The transport's `requestTimeout`, when a request gives none. */
    readonly requestTimeout: Duration.Input | undefined;
}

type SessionKey = EndpointRequest["session"];

/** Whether the session is still `provider`'s, and still holds the token that was refused. */
const stillFor = (
    site: RenewalSite,
    session: SessionKey,
    provider: Provider,
    refused: AccessToken,
): boolean => {
    const held = site.ledger.view(session)?.access;
    return (
        site.ledger.providerOf(session) === provider &&
        held !== undefined &&
        Redacted.value(held) === Redacted.value(refused)
    );
};

/** Authenticates the session with what its provider gives now; answers the token, or nothing. */
export const renewOnce = (
    site: RenewalSite,
    session: SessionKey,
    refused: AccessToken,
): Effect.Effect<AccessToken | undefined> =>
    Effect.gen(function* () {
        const provider = site.ledger.providerOf(session);
        if (provider === undefined) return undefined;
        const credentials = yield* Effect.option(provider);
        if (credentials._tag === "None") return undefined;
        if (!stillFor(site, session, provider, refused)) return undefined;
        const provided = providedCall(credentials.value);
        if (provided === undefined) return undefined;
        // Checked again as it is written: a sign-in of the caller's that ended meanwhile, or is
        // still out, makes the session the caller's, and the renewal's is never sent after it.
        const exit = yield* Effect.exit(
            site.authenticate(
                {
                    method: provided.method,
                    params: provided.params,
                    ...(session === undefined ? {} : { session }),
                },
                () => stillFor(site, session, provider, refused),
            ),
        );
        if (Exit.isFailure(exit)) return undefined;
        const tokens: Tokens | undefined =
            provided.method === "authenticate"
                ? { access: provided.token, refresh: undefined }
                : tokensOf(exit.value);
        // Checked again in the turn the tokens are installed: a sign-in the caller completed
        // meanwhile is never overwritten.
        if (tokens === undefined || !stillFor(site, session, provider, refused)) return undefined;
        if (Redacted.value(tokens.access) === Redacted.value(refused)) return undefined;
        site.ledger.authenticated(session, tokens);
        site.renewed({
            session,
            authentication: "credentials",
            refusals: [],
            access: tokens.access,
            refresh: tokens.refresh,
        });
        return tokens.access;
    });

/**
 * One deadline over a request and its renewal (decision 19): what is left of `limit` once the
 * time since `began` is taken off, or nothing when there is no limit. A limit that is not a
 * length of time is left as it is, for the request to refuse.
 */
export const leftOf = (
    limit: Duration.Input | undefined,
    began: number,
): Effect.Effect<Duration.Input | undefined> =>
    limit === undefined
        ? Effect.succeed(undefined)
        : Effect.map(Clock.currentTimeMillis, (now) => {
              const millis = Duration.fromInput(limit);
              return millis._tag === "None"
                  ? limit
                  : Duration.millis(Math.max(0, Duration.toMillis(millis.value) - (now - began)));
          });

/** The transport's endpoint request, renewing a refused token once, all under one deadline. */
export const renewingEndpoint =
    (site: RenewalSite) =>
    (request: EndpointRequest): Effect.Effect<EndpointAnswer, EndpointFailure> =>
        Effect.suspend(() => {
            const refused = site.ledger.view(request.session)?.access;
            const limit = request.timeout ?? site.requestTimeout;
            return Effect.flatMap(Clock.currentTimeMillis, (began) =>
                Effect.flatMap(site.ask(request), (answer) => {
                    if (
                        answer.status !== 401 ||
                        request.ownAnswer === true ||
                        refused === undefined ||
                        request.body instanceof ReadableStream
                    ) {
                        return Effect.succeed(answer);
                    }
                    const renewal = renewOnce(site, request.session, refused);
                    return Effect.flatMap(leftOf(limit, began), (left) =>
                        Effect.flatMap(
                            left === undefined
                                ? renewal
                                : Effect.timeoutOrElse(renewal, {
                                      duration: left,
                                      orElse: () => Effect.succeed(undefined),
                                  }),
                            (renewed) =>
                                renewed === undefined
                                    ? Effect.succeed(answer)
                                    : Effect.flatMap(leftOf(limit, began), (rest) =>
                                          site.ask(
                                              rest === undefined
                                                  ? request
                                                  : { ...request, timeout: rest },
                                          ),
                                      ),
                        ),
                    );
                }),
            );
        });

/** What a streamed request's renewal needs: the stream, and whether a renewal lets it go again. */
export interface StreamRenewal {
    readonly stream: (
        request: EndpointRequest,
    ) => Stream.Stream<Uint8Array, EndpointFailure | SurrealHttpError>;
    /** Renews the session's refused token; answers whether the request may go again. */
    readonly renew: (session: SessionKey, refused: AccessToken) => Effect.Effect<boolean>;
    readonly view: (session: SessionKey) => SessionView | undefined;
    readonly requestTimeout: Duration.Input | undefined;
}

/**
 * A streamed request whose head the server refused with 401, sent once more after the token is
 * renewed, as 2.2.2's raw export was: the refusal comes before any byte of the answer, so nothing
 * was read. A body that is a stream is never sent again.
 */
export const renewingStream =
    (site: StreamRenewal) =>
    (request: EndpointRequest): Stream.Stream<Uint8Array, EndpointFailure | SurrealHttpError> =>
        Stream.suspend(() => {
            const refused = site.view(request.session)?.access;
            if (refused === undefined || request.body instanceof ReadableStream) {
                return site.stream(request);
            }
            const deadline = request.timeout ?? site.requestTimeout;
            return Stream.catchTag(site.stream(request), "SurrealHttpError", (error) => {
                if (error.status !== 401) return Stream.fail(error);
                const renewal = site.renew(request.session, refused);
                return Stream.unwrap(
                    Effect.map(
                        deadline === undefined
                            ? renewal
                            : Effect.timeoutOrElse(renewal, {
                                  duration: deadline,
                                  orElse: () => Effect.succeed(false),
                              }),
                        (again) => (again ? site.stream(request) : Stream.fail(error)),
                    ),
                );
            });
        });

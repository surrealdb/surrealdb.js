/**
 * A request to one of the server's HTTP endpoints beside `/rpc`, as 2.2.2's `fetchSurreal` makes
 * it (`internal/http.ts:147-300`) for `/import`, `/export` and `/ml/export`, over HTTP and from a
 * WebSocket connection alike: the address with `http` for `ws`, the session's namespace and
 * database as headers and its token as the bearer. The WebSocket and HTTP transports grant it as
 * `Capability.Endpoints` (decision 30).
 *
 * It is admitted as a call is: its check is made in the turn the `fetch` is called, and refuses
 * it unsent (decision 33). One deadline covers the upload and the read of the whole answer
 * (decision 19). Interrupting it aborts the `fetch` (decision 20). The transport's closing ends
 * one in flight, as it ends a written call (decision 22). A status is the caller's to read: it
 * is not sent again, since the server may have run the request (ruling 7 of the third review).
 */
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import {
    SurrealConnectionUnavailableError,
    SurrealEncodeError,
    SurrealEndpointTerminatedError,
    SurrealHttpError,
    SurrealTimeoutError,
} from "../errors.ts";
import type {
    EndpointAnswer,
    EndpointBody,
    EndpointFailure,
    EndpointRequest,
    ProgressCallback,
} from "../transport/Transport.ts";
import type { HttpUrl } from "../Url.ts";
import { exactBuffer } from "./bytes.ts";
import type { Fetch } from "./health.ts";
import { endpointOf, type HttpSession } from "./http.ts";
import { countedBody, readAll, reporterOf } from "./progress.ts";

/** The URL of an endpoint: its path under the base `/rpc` sits under, and its query. */
export const endpointUrl = (url: HttpUrl, request: EndpointRequest): URL => {
    const at = endpointOf(url, { kind: "rpc" });
    at.pathname = `${at.pathname.slice(0, -4)}${request.path}`;
    for (const [name, value] of request.search ?? []) at.searchParams.append(name, value);
    return at;
};

/**
 * The headers of a request: its own, then the session's namespace, database and token, which a
 * request's own header of the same name, compared without case, does not replace.
 */
export const endpointHeaders = (
    request: EndpointRequest,
    session: HttpSession,
): Record<string, string> => {
    const headers: Record<string, string> = {};
    for (const name of Object.keys(request.headers ?? {})) {
        const value = request.headers?.[name];
        if (value !== undefined) headers[name] = value;
    }
    // A header's name is compared without case, as HTTP compares it: the session's replaces the
    // request's own of the same name, so one of each goes.
    const set = (name: string, value: string) => {
        for (const own of Object.keys(headers)) {
            if (own.toLowerCase() === name.toLowerCase()) delete headers[own];
        }
        headers[name] = value;
    };
    if (session.namespace !== undefined && session.namespace !== "") {
        set("Surreal-NS", session.namespace);
    }
    if (session.database !== undefined && session.database !== "") {
        set("Surreal-DB", session.database);
    }
    if (session.token !== undefined) {
        const value = Redacted.value(session.token);
        if (value !== "") set("Authorization", `Bearer ${value}`);
    }
    return headers;
};

/** The methods the Fetch standard forbids a request to have. */
const forbiddenMethods: ReadonlySet<string> = new Set(["CONNECT", "TRACE", "TRACK"]);

/**
 * The headers of a request, each checked as `fetch` checks it: one it would refuse, by its name or
 * its value, fails the request unsent with `SurrealEncodeError` at `headers.<name>`, and a method
 * it would refuse at `method`, rather than as a request lost below HTTP.
 */
export const checkedHeaders = (
    request: EndpointRequest,
    session: HttpSession,
): Effect.Effect<Record<string, string>, SurrealEncodeError> =>
    Effect.suspend(() => {
        // A method the Fetch standard forbids, `TRACE` among those a request can name, is
        // refused as unsent, at `method`: `fetch` refuses it, where it does, only once called.
        if (forbiddenMethods.has(request.method.toUpperCase())) {
            return Effect.fail(
                new SurrealEncodeError({
                    path: "method",
                    cause: `fetch does not send a ${request.method} request`,
                }),
            );
        }
        const headers = endpointHeaders(request, session);
        for (const name of Object.keys(headers)) {
            const value = headers[name] ?? "";
            try {
                new Headers([[name, value]]);
            } catch (cause) {
                return Effect.fail(new SurrealEncodeError({ path: `headers.${name}`, cause }));
            }
        }
        return Effect.succeed(headers);
    });

/** A body as `fetch` takes it. Bytes are given an `ArrayBuffer` of their own. */
const bodyOf = (body: EndpointBody | undefined): BodyInit | null =>
    body === undefined
        ? null
        : typeof body === "string" || body instanceof Blob || body instanceof ReadableStream
          ? body
          : exactBuffer(body);

/** What `fetch` is given, and `duplex`, which a streamed body needs and the DOM type lacks. */
type EndpointInit = RequestInit & { readonly duplex?: "half" };

/** How one transport reaches its endpoints. */
export interface EndpointSite {
    readonly fetch: Fetch;
    readonly url: HttpUrl;
    /** The transport's `requestTimeout`, when a request gives none. */
    readonly requestTimeout: Duration.Input | undefined;
    /** What the session holds now. Read in the turn the request is sent. */
    readonly session: (request: EndpointRequest) => HttpSession;
    /** Whether the transport has closed. */
    readonly closed: () => boolean;
    /** Completes when the transport closes. */
    readonly closing: Effect.Effect<void>;
    /**
     * Whether `fetch` is the runtime's own: then, in a browser, an upload whose progress is asked
     * for goes with `XMLHttpRequest`, as 2.2.2 sends it, since a browser streams a request body
     * only over HTTP/2, if at all.
     */
    readonly ownFetch: boolean;
}

/** The runtime's `XMLHttpRequest`, where it has one: a browser's. */
const xhrOf = (): typeof XMLHttpRequest | undefined =>
    typeof XMLHttpRequest === "function" ? XMLHttpRequest : undefined;

/**
 * An upload with `XMLHttpRequest`, which reports its progress in a browser (2.2.2's
 * `uploadWithXhr`). Interrupting it aborts the request.
 */
const uploadWithXhr = (
    Xhr: typeof XMLHttpRequest,
    url: URL,
    request: EndpointRequest,
    headers: Readonly<Record<string, string>>,
    body: string | Uint8Array | Blob,
    report: ProgressCallback,
    lost: () => SurrealEndpointTerminatedError,
): Effect.Effect<EndpointAnswer, SurrealEndpointTerminatedError> =>
    Effect.callback<EndpointAnswer, SurrealEndpointTerminatedError>((resume) => {
        const xhr = new Xhr();
        xhr.open(request.method, url.href);
        for (const name of Object.keys(headers)) {
            const value = headers[name];
            if (value !== undefined) xhr.setRequestHeader(name, value);
        }
        xhr.responseType = "arraybuffer";
        xhr.upload.onprogress = (event) =>
            report(
                event.lengthComputable
                    ? { loaded: event.loaded, total: event.total }
                    : { loaded: event.loaded },
            );
        xhr.onload = () => {
            const answer: unknown = xhr.response;
            resume(
                Effect.succeed({
                    status: xhr.status,
                    ...(xhr.statusText === "" ? {} : { statusText: xhr.statusText }),
                    contentType: xhr.getResponseHeader("Content-Type"),
                    body: answer instanceof ArrayBuffer ? new Uint8Array(answer) : new Uint8Array(),
                }),
            );
        };
        xhr.onerror = () => resume(Effect.fail(lost()));
        xhr.send(body instanceof Uint8Array ? exactBuffer(body) : body);
        return Effect.sync(() => xhr.abort());
    });

/** Every header of an answer, by its name in lower case, as `Headers` gives them. */
const headersOf = (headers: Headers): Readonly<Record<string, string>> => {
    const read: Record<string, string> = {};
    headers.forEach((value, name) => {
        read[name] = value;
    });
    return Object.freeze(read);
};

/** One request to an endpoint, answered with its status and its whole body. */
export const askEndpoint = (
    site: EndpointSite,
    request: EndpointRequest,
): Effect.Effect<EndpointAnswer, EndpointFailure> =>
    Effect.suspend((): Effect.Effect<EndpointAnswer, EndpointFailure> => {
        if (site.closed()) {
            return Effect.fail(new SurrealConnectionUnavailableError({ reason: "closed" }));
        }
        // Set when `fetch` is called: from then on the request may have reached the server.
        let started = false;
        const upload =
            request.uploadProgress === undefined ? undefined : reporterOf(request.uploadProgress);
        const download =
            request.downloadProgress === undefined
                ? undefined
                : reporterOf(request.downloadProgress);
        const lost = () =>
            new SurrealEndpointTerminatedError({ path: request.path, reason: "disconnected" });
        // One abort for the whole request, the read of its answer included: interrupting it, by
        // the caller, the deadline or the transport's closing, stops the download too.
        const abort = new AbortController();
        const ask = Effect.gen(function* () {
            // The check is made again in the turn the request is sent: what admitted it may have
            // ended while it waited (decision 33). A refusal is unsent.
            const refused = request.recheck();
            if (refused !== undefined) return yield* Effect.fail(refused);
            const headers = yield* checkedHeaders(request, site.session(request));
            const Xhr = xhrOf();
            const given = request.body;
            if (
                upload !== undefined &&
                site.ownFetch &&
                Xhr !== undefined &&
                given !== undefined &&
                !(given instanceof ReadableStream)
            ) {
                started = true;
                const answered = yield* uploadWithXhr(
                    Xhr,
                    endpointUrl(site.url, request),
                    request,
                    headers,
                    given,
                    upload.report,
                    lost,
                );
                const threw = upload.thrown();
                return threw === undefined ? answered : { ...answered, progressThrew: threw };
            }
            const response = yield* Effect.tryPromise({
                try: () => {
                    // With an upload's progress asked for, the body goes as a stream that counts
                    // what `fetch` reads of it, as 2.2.2 counts it outside a browser.
                    const given =
                        upload === undefined || request.body === undefined
                            ? bodyOf(request.body)
                            : countedBody(request.body, upload.report);
                    // A stream is piped to `fetch` under the request's abort, so interrupting the
                    // request cancels the caller's stream even where `fetch` ignores its signal,
                    // as 2.2.2 cancels it.
                    const body =
                        given instanceof ReadableStream
                            ? given.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), {
                                  signal: abort.signal,
                              })
                            : given;
                    const init: EndpointInit = {
                        method: request.method,
                        headers,
                        body,
                        signal: abort.signal,
                        // A redirect is the API's answer, and the session's token never follows
                        // it elsewhere, as 2.2.2 sent every request that carried one.
                        redirect: "manual",
                        ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
                    };
                    started = true;
                    return site.fetch(endpointUrl(site.url, request), init);
                },
                catch: lost,
            });
            const body = yield* readAll(response, download?.report, lost);
            const threw = upload?.thrown() ?? download?.thrown();
            return {
                status: response.status,
                ...(response.statusText === "" ? {} : { statusText: response.statusText }),
                contentType: response.headers.get("Content-Type"),
                headers: headersOf(response.headers),
                body,
                ...(threw === undefined ? {} : { progressThrew: threw }),
            };
        });
        const aborted = Effect.onInterrupt(ask, () => Effect.sync(() => abort.abort()));
        const timeout = request.timeout ?? site.requestTimeout;
        const timed =
            timeout === undefined
                ? aborted
                : Effect.timeoutOrElse(aborted, {
                      duration: timeout,
                      orElse: () =>
                          Effect.fail(
                              started
                                  ? new SurrealTimeoutError({ sent: true })
                                  : new SurrealTimeoutError({ sent: false }),
                          ),
                  });
        return Effect.raceFirst(
            timed,
            Effect.andThen(
                site.closing,
                Effect.suspend(() =>
                    Effect.fail(
                        started
                            ? new SurrealEndpointTerminatedError({
                                  path: request.path,
                                  reason: "closed",
                              })
                            : new SurrealConnectionUnavailableError({ reason: "closed" }),
                    ),
                ),
            ),
        );
    });

/**
 * One request to an endpoint whose answer's body is streamed as it arrives. A status other than
 * 200 fails it with the server's text. The deadline covers the answer's head; ending the stream,
 * by its reader or the transport's closing, aborts the request.
 */
export const streamEndpoint = (
    site: EndpointSite,
    request: EndpointRequest,
): Stream.Stream<Uint8Array, EndpointFailure | SurrealHttpError> =>
    Stream.unwrap(
        Effect.suspend(
            (): Effect.Effect<
                Stream.Stream<Uint8Array, EndpointFailure>,
                EndpointFailure | SurrealHttpError
            > => {
                if (site.closed()) {
                    return Effect.fail(new SurrealConnectionUnavailableError({ reason: "closed" }));
                }
                let started = false;
                const lost = () =>
                    new SurrealEndpointTerminatedError({
                        path: request.path,
                        reason: "disconnected",
                    });
                const abort = new AbortController();
                const head = Effect.gen(function* () {
                    const refused = request.recheck();
                    if (refused !== undefined) return yield* Effect.fail(refused);
                    const headers = yield* checkedHeaders(request, site.session(request));
                    const response = yield* Effect.tryPromise({
                        try: () => {
                            const body = bodyOf(request.body);
                            const init: EndpointInit = {
                                method: request.method,
                                headers,
                                body,
                                signal: abort.signal,
                                redirect: "manual",
                                ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
                            };
                            started = true;
                            return site.fetch(endpointUrl(site.url, request), init);
                        },
                        catch: lost,
                    });
                    if (response.status !== 200) {
                        const text = yield* Effect.tryPromise({
                            try: () => response.text(),
                            catch: lost,
                        });
                        return yield* Effect.fail(
                            new SurrealHttpError({
                                status: response.status,
                                ...(response.statusText === ""
                                    ? {}
                                    : { statusText: response.statusText }),
                                body: text,
                            }),
                        );
                    }
                    return response;
                }).pipe(Effect.onInterrupt(() => Effect.sync(() => abort.abort())));
                const timeout = request.timeout ?? site.requestTimeout;
                const timed =
                    timeout === undefined
                        ? head
                        : Effect.timeoutOrElse(head, {
                              duration: timeout,
                              orElse: () =>
                                  Effect.fail(
                                      started
                                          ? new SurrealTimeoutError({ sent: true })
                                          : new SurrealTimeoutError({ sent: false }),
                                  ),
                          });
                return Effect.map(timed, (response) =>
                    Stream.fromReadableStream({
                        evaluate: () => response.body ?? new ReadableStream<Uint8Array>(),
                        onError: lost,
                    }).pipe(
                        Stream.interruptWhen(
                            Effect.andThen(
                                site.closing,
                                Effect.fail(
                                    new SurrealEndpointTerminatedError({
                                        path: request.path,
                                        reason: "closed",
                                    }),
                                ),
                            ),
                        ),
                        Stream.ensuring(Effect.sync(() => abort.abort())),
                    ),
                );
            },
        ),
    );

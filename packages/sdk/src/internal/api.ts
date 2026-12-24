/**
 * The calls of `SurrealApi` (`Api.ts`) on one route: each runs `api::invoke` as a query, or asks
 * the `/api` endpoint (`api-endpoint.ts`), after the route's admission and the version gate, and
 * reads the response field by field.
 *
 * Internal: not exported from the entry.
 */
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type {
    ApiEndpointFailure,
    ApiFailure,
    ApiMethod,
    ApiOptions,
    ApiRequestDecoder,
    ApiResponse,
    SessionApi,
    SurrealApi,
} from "../Api.ts";
import { render, surql } from "../BoundQuery.ts";
import type { Exactly } from "../body.ts";
import type * as Capability from "../Capability.ts";
import { type AnyDecoder, type Decode, load } from "../decoder.ts";
import {
    type SurrealDecodeError,
    SurrealEncodeError,
    SurrealProtocolError,
    SurrealUnsuccessfulApiError,
} from "../errors.ts";
import { CurrentRequestTimeout } from "../RequestTimeout.ts";
import { type Route, requireFeature, resultsOf, send } from "../Route.ts";
import { operation } from "../telemetry.ts";
import { bodyOfAnswer, mediaType, type Selection, type Sent, viaEndpoint } from "./api-endpoint.ts";

// ---------------------------------------------------------------------------------------------

/** What the one implementation of every call reads, by name. */
interface AnyRequest {
    readonly body?: unknown;
    readonly method?: string | undefined;
    readonly headers?: Readonly<Record<string, string>> | undefined;
    readonly query?: Readonly<Record<string, string>> | undefined;
    readonly value?: boolean | undefined;
    readonly decoder?: AnyDecoder | undefined;
    readonly request?: ApiRequestDecoder | undefined;
}

/**
 * The body as the request's decoder gives it, or as it is when there is none. A body the decoder
 * refuses is not sent: `SurrealEncodeError` at `body`, with the decoder's issue as its cause.
 */
const bodyOf = (request: AnyRequest | undefined): Effect.Effect<unknown, SurrealEncodeError> => {
    const checker = request?.request;
    if (checker === undefined) return Effect.succeed(request?.body);
    return Effect.flatMap(load(checker), (check) =>
        Effect.mapError(
            check(request?.body, 0),
            (refused) => new SurrealEncodeError({ path: "body", cause: refused.cause }),
        ),
    );
};

declare const BodyOutputId: unique symbol;
/** What a decoder gave, inside the body: opaque, as `Query.ts`'s `DecoderOutput` is. */
interface BodyOutput {
    readonly [BodyOutputId]: typeof BodyOutputId;
}
declare const BodyServicesId: unique symbol;
/** The decoder's services, inside the body: opaque, so no other service is absorbed. */
export interface BodyServices {
    readonly [BodyServicesId]: typeof BodyServicesId;
}

const keep = (input: unknown) => Effect.succeed(input);

const decoderOf = (
    options: AnyRequest | undefined,
): Effect.Effect<Decode<BodyOutput, BodyServices>> =>
    // Type assertion, at a boundary: what a decoder gives is `unknown` here and its services are
    // the widest decoder's; they are made the opaque `BodyOutput` and `BodyServices`, which only
    // this function gives, so that the check of the body can tell them from any other.
    (options?.decoder === undefined
        ? Effect.succeed(keep)
        : load(options.decoder)) as Effect.Effect<Decode<BodyOutput, BodyServices>>; // type assertion: see the comment above

/**
 * The query parameters of a request, read by name. A request's `query` is its parameters, not the
 * text of a query, so it is read here and nowhere else in this file.
 */
const parametersOf = (request: AnyRequest | undefined) => {
    if (request === undefined) return undefined;
    const { query: parameters } = request;
    return parameters;
};

/** A path under a prefix, as 2.2.2's `normalizePath` joins them: one leading `/`, no empty part. */
export const joinPath = (prefix: string, path: string): string =>
    `/${[...prefix.split("/"), ...path.split("/")].filter(Boolean).join("/")}`;

const isSuccessful = (status: number) => status >= 200 && status < 300;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The response `api::invoke` answered with, checked field by field: a status that is a number,
 * and headers that are text. Anything else is not an answer the call can have.
 */
const responseOf = (answer: unknown): Effect.Effect<ApiResponse<unknown>, SurrealProtocolError> => {
    if (!isRecord(answer) || typeof answer.status !== "number") {
        return Effect.fail(
            new SurrealProtocolError({ reason: "unexpected-answer", cause: answer }),
        );
    }
    const headers: Record<string, string> = {};
    if (isRecord(answer.headers)) {
        for (const [name, value] of Object.entries(answer.headers)) {
            if (typeof value === "string") headers[name] = value;
        }
    }
    const ok = isSuccessful(answer.status);
    const read = { ok, status: answer.status, headers: Object.freeze(headers) };
    // A body a middleware serialised comes as bytes: it is read by its content type, as the
    // endpoint's is (`api-endpoint.ts`), so one definition answers both routes alike.
    const typed = Object.entries(headers).find(([name]) => name.toLowerCase() === "content-type");
    // The bytes come as an `ArrayBuffer` from the wire, or a `Uint8Array` from a codec.
    const bytes =
        answer.body instanceof ArrayBuffer
            ? new Uint8Array(answer.body)
            : answer.body instanceof Uint8Array
              ? answer.body
              : undefined;
    const body =
        bytes !== undefined && typed !== undefined
            ? bodyOfAnswer(bytes, mediaType(typed[1]))
            : Effect.succeed(answer.body);
    // The key is there when there is no body, as 2.2.2 gives it.
    return Effect.map(
        body,
        (answered): ApiResponse<unknown> => Object.freeze({ ...read, body: answered }),
    );
};

/** Text values only, copied by name: a header or a parameter is text on the wire. */
const textRecord = (
    path: string,
    record: Readonly<Record<string, string>> | undefined,
): Effect.Effect<Record<string, string>, SurrealEncodeError> => {
    const copy: Record<string, string> = {};
    for (const [name, value] of Object.entries(record ?? {})) {
        if (typeof value !== "string") {
            return Effect.fail(
                new SurrealEncodeError({ path: `${path}.${name}`, cause: { reason: "not-text" } }),
            );
        }
        copy[name] = value;
    }
    return Effect.succeed(copy);
};

/**
 * Headers by their name in lower case, a later spelling of a name replacing an earlier one: a
 * header's name has no case (RFC 9110, section 5.1), so one name is sent once, and `header(name,
 * null)` removes it however it was spelt.
 */
const byLowerName = <V>(record: Readonly<Record<string, V>> | undefined): Record<string, V> => {
    const keyed: Record<string, V> = {};
    for (const [name, value] of Object.entries(record ?? {})) keyed[name.toLowerCase()] = value;
    return keyed;
};

/** One call by `api::invoke`, as a query of the route, and its response read. */
const viaQuery = (route: Route, target: string, invocation: object) =>
    Effect.gen(function* () {
        const text = yield* render(surql`api::invoke(${target}, ${invocation})`);
        const query = Effect.flatMap(send(route, "query", [text.query, text.bindings]), resultsOf);
        // Only a rejected query can authorize a retry. An API response, even a 409,
        // may describe a write the server has already performed.
        const results = yield* route.observeInvocation === undefined
            ? query
            : route.observeInvocation(query);
        return yield* responseOf(results[0]);
    });

/** What one call sends, read and checked: a reach takes it to `api::invoke` or the endpoint. */
type Reach<E, R> = (sent: Sent) => Effect.Effect<ApiResponse<unknown>, E, R>;

/**
 * The one body of a call, for a reach: the version gate, the decoders, the headers and the
 * parameters, then the reach, then the status and the decoded body. Each form instantiates it with
 * its own reach, and checks what it gives against its own channels.
 */
export const invokeWith = <E, R>(
    route: Route,
    prefix: string,
    headers: Readonly<Record<string, string>>,
    reach: Reach<E, R>,
) =>
    operation("api")(function* (path: string, request?: AnyRequest) {
        // One deadline over the call (decision 19): the time the version gate waited for a
        // background start is taken off what the reach is given, as `send` takes it off a call.
        const override = yield* Effect.service(CurrentRequestTimeout);
        const limit = override ?? route.limit;
        const began = yield* Clock.currentTimeMillis;
        yield* requireFeature(route, "api");
        const waited = (yield* Clock.currentTimeMillis) - began;
        const deadline =
            route.started === undefined || limit === undefined
                ? override
                : Duration.millis(Math.max(0, Duration.toMillis(limit) - waited));
        const decode = yield* decoderOf(request);
        const method = request?.method ?? "get";
        const target = joinPath(prefix, path);
        const own = byLowerName(yield* textRecord("headers", request?.headers));
        const sentHeaders = yield* textRecord("headers", { ...headers, ...own });
        const query = yield* textRecord("query", parametersOf(request));
        const sentBody = yield* bodyOf(request);
        const sent = reach({
            target,
            method,
            headers: sentHeaders,
            parameters: query,
            body: sentBody,
        });
        const response = yield* deadline === undefined
            ? sent
            : Effect.provideService(CurrentRequestTimeout)(deadline)(sent);
        const successful = response.ok;
        if (request?.value === true && !successful) {
            return yield* new SurrealUnsuccessfulApiError({
                path: target,
                method,
                status: response.status,
                headers: response.headers,
                body: response.body,
            });
        }
        // Only the body of a successful response is decoded: an error carries another body.
        const body =
            successful && request?.decoder !== undefined
                ? yield* decode(response.body, 0)
                : response.body;
        if (request?.value === true) return body;
        return Object.freeze({ ...response, body });
    });

/** The reach by `api::invoke`: the body is sent only when there is one, so no `NONE` for it. */
export const byInvoke =
    (route: Route): Reach<ApiFailure, never> =>
    (sent) =>
        viaQuery(
            route,
            sent.target,
            sent.body === undefined
                ? { method: sent.method, headers: sent.headers, query: sent.parameters }
                : {
                      method: sent.method,
                      headers: sent.headers,
                      query: sent.parameters,
                      body: sent.body,
                  },
        );

/** The calls of one API on a route by `api::invoke`, with its prefix and its headers. */
export const apiOf = <TPaths, R>(route: Route, options?: ApiOptions): SurrealApi<TPaths, R> => {
    const make = (headers: Readonly<Record<string, string>>): SurrealApi<TPaths, R> => {
        const invoke = invokeWith(route, options?.prefix ?? "", headers, byInvoke(route));
        // Checked against this form's own channels (`body.ts`): no endpoint, no endpoint failure.
        const checked = invoke satisfies Exactly<
            typeof invoke,
            unknown,
            ApiFailure | SurrealUnsuccessfulApiError | SurrealDecodeError,
            BodyServices
        >;
        return assemble<TPaths, R, ApiFailure>(checked, headers, make);
    };
    return make(Object.freeze(byLowerName(options?.headers)));
};

/**
 * The calls of one API on a session's route through the `/api` endpoint (`api-endpoint.ts`),
 * with the session's namespace and database.
 */
export const endpointApiOf = <TPaths>(
    route: Route,
    at: Selection,
    options?: ApiOptions,
): SurrealApi<TPaths, Capability.Endpoints, ApiEndpointFailure> => {
    type Api = SurrealApi<TPaths, Capability.Endpoints, ApiEndpointFailure>;
    const make = (headers: Readonly<Record<string, string>>): Api => {
        const invoke = invokeWith(route, options?.prefix ?? "", headers, (sent) =>
            viaEndpoint(route, at, sent),
        );
        // Checked against this form's own channels (`body.ts`).
        const checked = invoke satisfies Exactly<
            typeof invoke,
            unknown,
            ApiEndpointFailure | SurrealUnsuccessfulApiError | SurrealDecodeError,
            BodyServices | Capability.Endpoints
        >;
        return assemble<TPaths, Capability.Endpoints, ApiEndpointFailure>(checked, headers, make);
    };
    return make(Object.freeze(byLowerName(options?.headers)));
};

/**
 * A session's `api`: by `api::invoke`, or through the endpoint when the options say
 * `endpoint: true`, read by its name.
 */
export const sessionApiOf = (route: Route, at: Selection): SessionApi =>
    // Type assertion, at a boundary: the two forms of `SessionApi` are one function at run time,
    // which reads `endpoint` from the options; each branch gives the form its type names.
    ((options?: ApiOptions & { readonly endpoint?: boolean }) =>
        options?.endpoint === true
            ? endpointApiOf(route, at, options)
            : apiOf(route, options)) as SessionApi; // type assertion: see the comment above

/** One checked body, with its channels, as the one function behind every method. */
type Checked<E, Needs> = (path: string, request?: AnyRequest) => Effect.Effect<unknown, E, Needs>;

/** The methods of one API value from its checked body, and `header`, which makes another. */
const assemble = <TPaths, R, F>(
    checked: Checked<F | SurrealUnsuccessfulApiError | SurrealDecodeError, BodyServices | R>,
    headers: Readonly<Record<string, string>>,
    make: (headers: Readonly<Record<string, string>>) => SurrealApi<TPaths, R, F>,
): SurrealApi<TPaths, R, F> => {
    const by = (method: ApiMethod) => (path: string, request?: AnyRequest) =>
        checked(path, {
            method,
            body: request?.body,
            headers: request?.headers,
            query: parametersOf(request),
            value: request?.value,
            decoder: request?.decoder,
            request: request?.request,
        });
    // Each type assertion below gives the checked body of its form, whose channels its caller
    // proved exactly (`apiOf`, `endpointApiOf`), the public type of the call: the overloads, which
    // one function cannot be declared with, and the route's `R`, which no body needs at run time.
    const api = {
        header: (name: string, value: string | null) => {
            const next: Record<string, string> = { ...headers };
            if (value === null) delete next[name.toLowerCase()];
            else next[name.toLowerCase()] = value;
            return make(Object.freeze(next));
        },
        invoke: checked as SurrealApi<TPaths, R, F>["invoke"],
        get: by("get") as SurrealApi<TPaths, R, F>["get"],
        post: by("post") as SurrealApi<TPaths, R, F>["post"],
        put: by("put") as SurrealApi<TPaths, R, F>["put"],
        delete: by("delete") as SurrealApi<TPaths, R, F>["delete"],
        patch: by("patch") as SurrealApi<TPaths, R, F>["patch"],
        trace: by("trace") as SurrealApi<TPaths, R, F>["trace"],
    } satisfies SurrealApi<TPaths, R, F>;
    return Object.freeze(api);
};

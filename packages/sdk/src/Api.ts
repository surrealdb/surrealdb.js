/**
 * The custom API endpoints a database defines with `DEFINE API`, as 2.2.2's `SurrealApi` reaches
 * them, in the form of 3.0: `session.api<Paths>(options)` gives a value whose calls are Effects.
 *
 * The paths are typed as 2.2.2 types them: a definition such as
 * `{ "/users": { get: [void, User[]] } }` names the paths, the methods each allows and the body
 * each takes, and a path, a method or a body the definition does not allow does not compile. What
 * a response holds is `unknown` unless the call has a `decoder` (decision 10); a definition that
 * names the response's type then refuses a decoder whose output is not that type.
 *
 * Each call (`internal/api.ts`) runs `api::invoke` as a query, as 2.2.2 does over WebSocket and the embedded engines,
 * inside the transaction of a transaction's handle as well. It needs SurrealDB 3.0 or later:
 * before, nothing is sent and the call fails with `SurrealUnsupportedFeatureError`, as 2.2.2's
 * feature check does.
 *
 * A session's `api({ endpoint: true })` sends each call to the server's `/api/:namespace/:database`
 * endpoint instead (`internal/api-endpoint.ts`), as 2.2.2 did over HTTP: a caller who may not run
 * a query may still call an API. Its calls need `Capability.Endpoints`, which the WebSocket and
 * HTTP layers grant, and fail with `ApiEndpointFailure`.
 *
 * 2.2.2's builder becomes options (decision 9): `.header()` and `.query()` are `headers` and
 * `query`, `.value()` is `value: true`, `.response(schema)` is `decoder` and `.request(schema)` is
 * `request`. `SurrealApi#header` gives a new value with the header and leaves the one it was called
 * on as it was: nothing the caller holds can be changed under another holder (decision 35).
 */
import type * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import type * as StandardSchema from "effect/StandardSchema";
import type * as Capability from "./Capability.ts";
import type {
    AnyDecoder,
    Decoded,
    DecoderServices,
    WithDecoder,
    WithoutDecoder,
} from "./decoder.ts";
import type {
    CallFailure,
    SurrealConnectionUnavailableError,
    SurrealDecodeError,
    SurrealEncodeError,
    SurrealEndpointTerminatedError,
    SurrealProtocolError,
    SurrealTimeoutError,
    SurrealUnsuccessfulApiError,
    SurrealUnsupportedFeatureError,
    SurrealUsageError,
} from "./errors.ts";

// ---------------------------------------------------------------------------------------------
// Requests, responses and paths, as 2.2.2 has them
// ---------------------------------------------------------------------------------------------

/** What `invoke` sends: a body, a method, headers and query parameters (2.2.2's `ApiRequest`). */
export interface ApiRequest<T = unknown> {
    readonly body?: T;
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly query?: Readonly<Record<string, string>>;
}

/**
 * What an endpoint answered: its status, its headers and its body, when it gave one. `ok` says
 * whether the status is between 200 and 299: only such a body is decoded, so only it has the
 * decoder's type, and the body of another is `unknown` (decision 10).
 */
export type ApiResponse<T = unknown> =
    | {
          readonly ok: true;
          readonly status: number;
          readonly headers: Readonly<Record<string, string>>;
          /** `undefined` when the endpoint gave no body; the key is there either way, as in 2.2.2. */
          readonly body: T | undefined;
      }
    | {
          readonly ok: false;
          readonly status: number;
          readonly headers: Readonly<Record<string, string>>;
          readonly body: unknown;
      };

/** The methods a path can define. */
export type ApiMethod = "get" | "post" | "put" | "delete" | "patch" | "trace";

/** A method's request and response body, or nothing said of either. */
type MethodDef = readonly [unknown, unknown] | readonly [];

/** A definition for a single API path: the methods it allows, each with its bodies. */
export type PathDef = Partial<Record<ApiMethod, MethodDef>>;

/** The paths of an API whose definition is not given: any path, any method, `unknown` bodies. */
export type DefaultPaths = { [path: string]: PathDef };

/** The paths of a definition that allow a method. */
export type ValidPaths<TPaths, M extends ApiMethod> = {
    [K in Extract<keyof TPaths, string>]: M extends keyof TPaths[K] ? K : never;
}[Extract<keyof TPaths, string>];

type MethodOf<TPaths, P, M extends ApiMethod> = P extends keyof TPaths
    ? M extends keyof TPaths[P]
        ? TPaths[P][M]
        : never
    : never;

/** The request body a path's method takes: what the definition says, `unknown` otherwise. */
export type RequestBody<TPaths, P, M extends ApiMethod> = MethodOf<TPaths, P, M> extends readonly [
    infer Req,
    unknown,
]
    ? Req
    : unknown;

/** The response body a path's method answers with, as the definition says, `unknown` otherwise. */
export type ResponseBody<TPaths, P, M extends ApiMethod> = MethodOf<TPaths, P, M> extends readonly [
    unknown,
    infer Res,
]
    ? Res
    : unknown;

// ---------------------------------------------------------------------------------------------
// The options of a call
// ---------------------------------------------------------------------------------------------

/** What every call takes beside its body and its decoder. */
export interface ApiCallFields {
    /** Headers for this call, over those of the API value. */
    readonly headers?: Readonly<Record<string, string>>;
    /** The query parameters of this call. */
    readonly query?: Readonly<Record<string, string>>;
    /**
     * Answer with the response's body alone, and fail with `SurrealUnsuccessfulApiError` when its
     * status is not between 200 and 299 (2.2.2's `.value()`). Only `true`: a `boolean` would
     * leave the call's answer and its errors unknown until it runs, so the types could not say them.
     */
    readonly value?: true;
}

/** A call of a method that takes a body. */
export interface ApiBodyFields<Req = unknown> extends ApiCallFields {
    readonly body?: Req;
    /**
     * Checks the body before the request is sent, as 2.2.2's `.request(schema)` does: what it
     * gives is what is sent, and a body it refuses fails the call with `SurrealEncodeError`,
     * nothing sent. A Standard Schema, or an Effect Schema that needs no service.
     */
    readonly request?: ApiRequestDecoder;
}

/** What can check a request's body: a decoder that needs no service. */
export type ApiRequestDecoder =
    | StandardSchema.StandardSchemaV1<unknown, unknown>
    | Schema.ConstraintDecoder<unknown, never>;

/** The options of `api()`: a prefix for every path, and headers for every call. */
export interface ApiOptions {
    readonly prefix?: string;
    readonly headers?: Readonly<Record<string, string>>;
}

/**
 * The options of a session's `api()` whose calls go to the server's `/api/:namespace/:database`
 * endpoint, as 2.2.2's calls over HTTP did, and not through `api::invoke`: a caller who may not
 * run a query may still call an API. They need `Capability.Endpoints` and a selected namespace
 * and database, and send the body as CBOR unless the call's `Content-Type` says otherwise.
 */
export interface ApiEndpointOptions extends ApiOptions {
    readonly endpoint: true;
}

/** The failures every call can have. */
export type ApiFailure = CallFailure | SurrealUnsupportedFeatureError;

/**
 * The failures of a call through the endpoint. Not a query, so no server error kind and no
 * terminated RPC call: the request is refused before it is sent, lost below HTTP, out of time, or
 * its answer cannot be read. Any status is an answer.
 */
export type ApiEndpointFailure =
    | SurrealUnsupportedFeatureError
    | SurrealConnectionUnavailableError
    | SurrealEndpointTerminatedError
    | SurrealTimeoutError<true>
    | SurrealTimeoutError<false>
    | SurrealUsageError
    | SurrealEncodeError
    | SurrealProtocolError;

/** The answer of a call: the response, or its body when `value` is set. */
export type ApiAnswer<O, T, E, R, F = ApiFailure> = Effect.Effect<
    O extends { readonly value: true } ? T : ApiResponse<T>,
    F | E | (O extends { readonly value: true } ? SurrealUnsuccessfulApiError : never),
    R
>;

/** `unknown` when what the decoder gives is the type the definition names, `never` otherwise. */
type Fits<A, Res> = [A] extends [Res] ? unknown : never;

/** `never` when `O` has a key `Shape` has not, so a misspelt option does not compile. */
type Only<O, Shape> = [Exclude<keyof O, keyof Shape>] extends [never] ? unknown : never;

/** The two forms of one method: with a decoder first, then without one (decision 36). */
interface ApiCall<TPaths, M extends ApiMethod, Fields, R, F> {
    <P extends ValidPaths<TPaths, M>, D extends AnyDecoder, const O extends Fields = Fields>(
        path: P,
        options: Fields &
            WithDecoder<D> &
            O &
            Only<O, Fields & WithDecoder<D>> &
            Fits<Decoded<D>, ResponseBody<TPaths, P, M>>,
    ): ApiAnswer<O, Decoded<D>, SurrealDecodeError, DecoderServices<D> | R, F>;
    <P extends ValidPaths<TPaths, M>, const O extends Fields = Fields>(
        path: P,
        options?: Fields & WithoutDecoder & O & Only<O, Fields & WithoutDecoder>,
    ): ApiAnswer<O, unknown, never, R, F>;
}

/** A method that takes a body, typed by the definition of its path. */
interface ApiBodyCall<TPaths, M extends ApiMethod, R, F> {
    <
        P extends ValidPaths<TPaths, M>,
        D extends AnyDecoder,
        const O extends ApiBodyFields<RequestBody<TPaths, P, M>> = ApiBodyFields<
            RequestBody<TPaths, P, M>
        >,
    >(
        path: P,
        options: ApiBodyFields<RequestBody<TPaths, P, M>> &
            WithDecoder<D> &
            O &
            Only<O, ApiBodyFields & WithDecoder<D>> &
            Fits<Decoded<D>, ResponseBody<TPaths, P, M>>,
    ): ApiAnswer<O, Decoded<D>, SurrealDecodeError, DecoderServices<D> | R, F>;
    <
        P extends ValidPaths<TPaths, M>,
        const O extends ApiBodyFields<RequestBody<TPaths, P, M>> = ApiBodyFields<
            RequestBody<TPaths, P, M>
        >,
    >(
        path: P,
        options?: ApiBodyFields<RequestBody<TPaths, P, M>> &
            WithoutDecoder &
            O &
            Only<O, ApiBodyFields & WithoutDecoder>,
    ): ApiAnswer<O, unknown, never, R, F>;
}

/** The request of `invoke`, with the options of a call. */
export interface ApiInvokeFields extends ApiRequest, ApiCallFields {
    /** As `ApiBodyFields.request`. */
    readonly request?: ApiRequestDecoder;
}

/**
 * The calls of one API. `TPaths` is its definition; `R` is what each call needs from its
 * surroundings, as for the session or the transaction it came from.
 */
export interface SurrealApi<TPaths = DefaultPaths, R = never, F = ApiFailure> {
    /**
     * A new API value with this header on every call, or without it when `value` is `null`. The
     * value it is called on is not changed.
     */
    readonly header: (name: string, value: string | null) => SurrealApi<TPaths, R, F>;
    /** Calls a path with any method; prefer the method's own call, which is typed by the paths. */
    readonly invoke: {
        <D extends AnyDecoder, const O extends ApiInvokeFields = ApiInvokeFields>(
            path: string,
            request: ApiInvokeFields &
                WithDecoder<D> &
                O &
                Only<O, ApiInvokeFields & WithDecoder<D>>,
        ): ApiAnswer<O, Decoded<D>, SurrealDecodeError, DecoderServices<D> | R, F>;
        <const O extends ApiInvokeFields = ApiInvokeFields>(
            path: string,
            request?: ApiInvokeFields &
                WithoutDecoder &
                O &
                Only<O, ApiInvokeFields & WithoutDecoder>,
        ): ApiAnswer<O, unknown, never, R, F>;
    };
    readonly get: ApiCall<TPaths, "get", ApiCallFields, R, F>;
    readonly post: ApiBodyCall<TPaths, "post", R, F>;
    readonly put: ApiBodyCall<TPaths, "put", R, F>;
    readonly delete: ApiBodyCall<TPaths, "delete", R, F>;
    readonly patch: ApiBodyCall<TPaths, "patch", R, F>;
    readonly trace: ApiBodyCall<TPaths, "trace", R, F>;
}

/**
 * A session's `api`: the form of `Queryable`'s, which calls `api::invoke`, and with
 * `endpoint: true` the form whose calls go to the `/api` endpoint and need
 * `Capability.Endpoints`. An `endpoint` that is only known to be a `boolean` fits neither, so
 * which one a call takes is always in its type.
 */
export interface SessionApi {
    <TPaths = DefaultPaths>(
        options: ApiEndpointOptions,
    ): SurrealApi<TPaths, Capability.Endpoints, ApiEndpointFailure>;
    <TPaths = DefaultPaths>(
        options?: ApiOptions & { readonly endpoint?: false },
    ): SurrealApi<TPaths>;
}

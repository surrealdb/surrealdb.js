/**
 * The custom API endpoints in the Promise facade: the core's `SurrealApi`, each call a
 * `SurrealPromise` that also takes `signal` and `timeout` (decision 14). The forms, the paths and
 * the answers are the core's, which `typecheck/promise/surface.ts` compares with equality.
 */
import type {
    AnyDecoder,
    ApiBodyFields,
    ApiCallFields,
    ApiFailure,
    ApiInvokeFields,
    ApiMethod,
    ApiResponse,
    Decoded,
    DecoderServices,
    DefaultPaths,
    RequestBody,
    ResponseBody,
    SurrealDecodeError,
    SurrealUnsuccessfulApiError,
    ValidPaths,
    WithDecoder,
    WithoutDecoder,
} from "@surrealdb/effect";
import type { CallOptions, SurrealPromise } from "./run.ts";
import type { Only, Within } from "./types.ts";

/** The answer of a call, as the core's `ApiAnswer` is, as a Promise. */
export type PromiseApiAnswer<O, T, E, F = ApiFailure> = SurrealPromise<
    O extends { readonly value: true } ? T : ApiResponse<T>,
    F | E | (O extends { readonly value: true } ? SurrealUnsuccessfulApiError : never)
>;

/** `unknown` when what the decoder gives is the type the definition names, `never` otherwise. */
type Fits<A, Res> = [A] extends [Res] ? unknown : never;

/** One method's two forms, with a decoder first (decision 36). */
interface PromiseApiCall<TPaths, M extends ApiMethod, Fields, S, F> {
    <
        P extends ValidPaths<TPaths, M>,
        D extends AnyDecoder,
        const O extends Fields & CallOptions = Fields & CallOptions,
    >(
        path: P,
        options: Fields &
            CallOptions &
            WithDecoder<D> &
            O &
            Only<O, Fields & CallOptions & WithDecoder<D>> &
            Within<DecoderServices<D>, S> &
            Fits<Decoded<D>, ResponseBody<TPaths, P, M>>,
    ): PromiseApiAnswer<O, Decoded<D>, SurrealDecodeError, F>;
    <P extends ValidPaths<TPaths, M>, const O extends Fields & CallOptions = Fields & CallOptions>(
        path: P,
        options?: Fields & CallOptions & WithoutDecoder & O & Only<O, Fields & CallOptions>,
    ): PromiseApiAnswer<O, unknown, never, F>;
}

/** A method that takes a body, typed by the definition of its path. */
interface PromiseApiBodyCall<TPaths, M extends ApiMethod, S, F> {
    <
        P extends ValidPaths<TPaths, M>,
        D extends AnyDecoder,
        const O extends ApiBodyFields<RequestBody<TPaths, P, M>> & CallOptions = ApiBodyFields<
            RequestBody<TPaths, P, M>
        > &
            CallOptions,
    >(
        path: P,
        options: ApiBodyFields<RequestBody<TPaths, P, M>> &
            CallOptions &
            WithDecoder<D> &
            O &
            Only<O, ApiBodyFields & CallOptions & WithDecoder<D>> &
            Within<DecoderServices<D>, S> &
            Fits<Decoded<D>, ResponseBody<TPaths, P, M>>,
    ): PromiseApiAnswer<O, Decoded<D>, SurrealDecodeError, F>;
    <
        P extends ValidPaths<TPaths, M>,
        const O extends ApiBodyFields<RequestBody<TPaths, P, M>> & CallOptions = ApiBodyFields<
            RequestBody<TPaths, P, M>
        > &
            CallOptions,
    >(
        path: P,
        options?: ApiBodyFields<RequestBody<TPaths, P, M>> &
            CallOptions &
            WithoutDecoder &
            O &
            Only<O, ApiBodyFields & CallOptions>,
    ): PromiseApiAnswer<O, unknown, never, F>;
}

/** The core's `SurrealApi`, each call a Promise. */
export interface PromiseApi<TPaths = DefaultPaths, S = never, F = ApiFailure> {
    readonly header: (name: string, value: string | null) => PromiseApi<TPaths, S, F>;
    readonly invoke: {
        <D extends AnyDecoder, const O extends ApiInvokeFields & CallOptions = ApiInvokeFields>(
            path: string,
            request: ApiInvokeFields &
                CallOptions &
                WithDecoder<D> &
                O &
                Only<O, ApiInvokeFields & CallOptions & WithDecoder<D>> &
                Within<DecoderServices<D>, S>,
        ): PromiseApiAnswer<O, Decoded<D>, SurrealDecodeError, F>;
        <const O extends ApiInvokeFields & CallOptions = ApiInvokeFields>(
            path: string,
            request?: ApiInvokeFields &
                CallOptions &
                WithoutDecoder &
                O &
                Only<O, ApiInvokeFields & CallOptions>,
        ): PromiseApiAnswer<O, unknown, never, F>;
    };
    readonly get: PromiseApiCall<TPaths, "get", ApiCallFields, S, F>;
    readonly post: PromiseApiBodyCall<TPaths, "post", S, F>;
    readonly put: PromiseApiBodyCall<TPaths, "put", S, F>;
    readonly delete: PromiseApiBodyCall<TPaths, "delete", S, F>;
    readonly patch: PromiseApiBodyCall<TPaths, "patch", S, F>;
    readonly trace: PromiseApiBodyCall<TPaths, "trace", S, F>;
}

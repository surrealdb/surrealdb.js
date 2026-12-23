/**
 * The helper types of 2.2.2 restored by ruling 18 (`Version`, `Nullable`, `DataStream`,
 * `FetchOptions`, `VersionInfo`), against the real declarations of `surrealdb`: each is 2.2.2's
 * definition. Nothing here runs.
 */

import {
    type Bindings,
    type DataStream,
    type FetchOptions,
    mergeBindings,
    type Nullable,
    queryParams,
    type SurrealEncodeError,
    type Version,
    type VersionInfo,
} from "@surrealdb/effect";
import type { Effect, Types } from "effect";

type Assert<T extends true> = T;

export type HelperTypes = [
    Assert<Types.Equals<Version, `${number}.${number}.${number}`>>,
    Assert<
        Types.Equals<Nullable<{ a: number; b: string }>, { a: number | null; b: string | null }>
    >,
    Assert<Types.Equals<DataStream, string | ReadableStream>>,
    Assert<Types.Equals<FetchOptions, Omit<RequestInit, "method" | "headers" | "body" | "signal">>>,
    Assert<Types.Equals<VersionInfo, { readonly version: string }>>,
];

export const release: Version = "3.3.4";

// @ts-expect-error a version is three numbers
export const notAVersion: Version = "3.3";

// @ts-expect-error FetchOptions leaves the method to the transport
export const withMethod: FetchOptions = { method: "POST" };

// `mergeBindings` (ruling 18): the merged bindings, or the refusal of a name both hold.
const mergedBindings = mergeBindings({ a: 1 }, { b: 2 });
export type MergeBindingsChannels = [
    Assert<Types.Equals<Effect.Success<typeof mergedBindings>, Bindings>>,
    Assert<Types.Equals<Effect.Error<typeof mergedBindings>, SurrealEncodeError>>,
    Assert<Types.Equals<Effect.Services<typeof mergedBindings>, never>>,
];

// `queryParams` (ruling 18): the parameters of a call, or the refusal of a binding conflict.
const params = queryParams("RETURN 1", "query", { trace: ["relations"] });
export type QueryParamsChannels = [
    Assert<Types.Equals<Effect.Success<typeof params>, ReadonlyArray<unknown>>>,
    Assert<Types.Equals<Effect.Error<typeof params>, SurrealEncodeError>>,
];

// @ts-expect-error a method of queryParams is query or gql
export const otherMethod = queryParams("RETURN 1", "select");

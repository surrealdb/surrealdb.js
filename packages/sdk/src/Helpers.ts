/**
 * Helper types of 2.2.2 that ruling 18 of the run to completion restores as 2.2.2 has them, since
 * no decision makes them meaningless (`types/helpers.ts`, `types/surreal.ts`). They are types
 * only: nothing in the client takes or gives them, as in 2.2.2 nothing but `version` used
 * `VersionInfo` and nothing used `DataStream`.
 */

/** A version of three numbers, as 2.2.2's `Version`: `3.3.4`. */
export type Version = `${number}.${number}.${number}`;

/** Each field of `T`, or `null`, as 2.2.2's `Nullable`. */
export type Nullable<T> = { [K in keyof T]: T[K] | null };

/** Text, or a stream of it, as 2.2.2's `DataStream`. */
export type DataStream = string | ReadableStream;

/** What a request of `fetch` carries beyond what the transport sets, as 2.2.2's `FetchOptions`. */
export type FetchOptions = Omit<RequestInit, "method" | "headers" | "body" | "signal">;

/** The server's version, as 2.2.2's `VersionInfo`. 3.0's `version` answers the text itself. */
export interface VersionInfo {
    readonly version: string;
}

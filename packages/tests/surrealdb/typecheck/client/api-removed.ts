/**
 * The 3.0 forms of the `ApiPromise` members removed by decision 9 and 10, each compiled: the row of
 * each in `v3/PARITY.md` names its form here.
 */

import {
    type ApiResponse,
    type CallFailure,
    type Capability,
    type Connection,
    jsonify,
    type QueryChunk,
    type SurrealUnsupportedFeatureError,
    surql,
} from "@surrealdb/effect";
import { Effect, type Stream, type Types } from "effect";

declare const db: Connection;

/** `ApiPromise#json`: an answer is `unknown` or decoded, and its JSON form is `jsonify(answer)`. */
export const json = db
    .api()
    .get("/users")
    .pipe(Effect.map((response) => jsonify(response)));

/** `ApiPromise#compile`: the call as text is `api::invoke`, a `BoundQuery` run with `query`. */
const invocation = surql`api::invoke(${"/users"}, ${{ method: "get", headers: {}, query: {} }})`;
export const compiled = db.query(invocation);

/** `ApiPromise#stream`: the chunks of that text as they arrive, under `Capability.Streaming`. */
const streamed: Stream.Stream<
    QueryChunk,
    CallFailure | SurrealUnsupportedFeatureError,
    Capability.Streaming
> = db.queryStream(invocation);
export const streamedChannels: Types.Equals<
    typeof streamed extends Stream.Stream<infer A, infer _E, infer R> ? [A, R] : never,
    [QueryChunk, Capability.Streaming]
> = true;

export const jsonAnswer: Types.Equals<
    typeof json extends Effect.Effect<infer _A, infer _E, infer R> ? R : never,
    never
> = true;
export type Response = ApiResponse;

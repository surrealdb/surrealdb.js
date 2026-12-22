/**
 * The list form of `query` (ruling 11 of the second review), against the real declarations of
 * `surrealdb`. Nothing here runs.
 *
 * - `query` takes a list of texts and bound queries, with the same channels as one text, and with
 *   a decoder, which sees every statement's result.
 * - `gql` takes no list, as 2.2.2's `gql` did not.
 * - A list holds only texts and bound queries: 3.0 has no builders (decision 9).
 * - The facade's `query` takes the same list.
 */

import {
    type BoundQuery,
    type CallFailure,
    type Connection,
    type QueryInput,
    type SurrealDecodeError,
    type SurrealUnsupportedFeatureError,
    surql,
} from "@surrealdb/effect";
import type { PromiseClient } from "@surrealdb/effect/promise";
import { type Effect, Schema, type Types } from "effect";

declare const db: Connection;
declare const client: PromiseClient<never>;
type Assert<T extends true> = T;

const list = db.query(["RETURN 1", surql`RETURN ${2}`]);
const decoded = db.query(["RETURN 1", "RETURN 2"], {
    decoder: Schema.Tuple([Schema.Number, Schema.Number]),
});

export type QueryListChannels = [
    Assert<Types.Equals<Effect.Success<typeof list>, ReadonlyArray<unknown>>>,
    Assert<Types.Equals<Effect.Error<typeof list>, CallFailure>>,
    Assert<Types.Equals<Effect.Services<typeof list>, never>>,
    Assert<Types.Equals<Effect.Success<typeof decoded>, readonly [number, number]>>,
    Assert<Types.Equals<QueryInput, string | BoundQuery | ReadonlyArray<string | BoundQuery>>>,
];

// @ts-expect-error gql takes one text, not a list
export const gqlList = db.gql(["MATCH (p:person) RETURN p"]);

// @ts-expect-error a list holds texts and bound queries only: there are no builders
export const notAQuery = db.query(["RETURN 1", 2]);

export const facade = client.query(["RETURN 1", surql`RETURN ${2}`], undefined, { timeout: 10 });

// @ts-expect-error the facade's gql takes one text, not a list
export const facadeGqlList = client.gql(["MATCH (p:person) RETURN p"]);

// The versioned function of 2.2.2's run(name, version, args) is an option (decision 9).
const versioned = db.run("ml::model", [1], { functionVersion: "1.0.0" });
const versionedDecoded = db.run("ml::model", [1], {
    functionVersion: "1.0.0",
    decoder: Schema.Number,
});
export type RunVersionChannels = [
    Assert<Types.Equals<Effect.Success<typeof versioned>, unknown>>,
    Assert<
        Types.Equals<Effect.Error<typeof versioned>, CallFailure | SurrealUnsupportedFeatureError>
    >,
    Assert<Types.Equals<Effect.Success<typeof versionedDecoded>, number>>,
    Assert<
        Types.Equals<
            Effect.Error<typeof versionedDecoded>,
            CallFailure | SurrealUnsupportedFeatureError | SurrealDecodeError
        >
    >,
];

// @ts-expect-error a function's version is text, not the DateTime of a VERSION clause
export const runAtDate = db.run("ml::model", [1], { functionVersion: 1 });

export const facadeRun = client.run("ml::model", [1], { functionVersion: "1.0.0", timeout: 10 });

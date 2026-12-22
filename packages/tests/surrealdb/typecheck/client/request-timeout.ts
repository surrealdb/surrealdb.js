/**
 * `Surreal.withRequestTimeout` (ruling 2 of the second review), against the real declarations of
 * `surrealdb`. Nothing here runs.
 *
 * - It changes none of the channels of what it is piped to: the success, the error union and the
 *   requirements are those of the call.
 * - It takes a duration or `"none"`, and nothing else.
 * - The facade takes it as `requestTimeout` beside `signal` and `timeout`, on an operation; not
 *   on `connect`, whose `requestTimeout` is the client's configured one.
 */

import { type Connection, type RequestTimeoutLimit, Surreal } from "@surrealdb/effect";
import type { PromiseClient } from "@surrealdb/effect/promise";
import { type Duration, Effect, type Types } from "effect";

declare const db: Connection;
declare const client: PromiseClient<never>;
type Assert<T extends true> = T;

const plain = db.query("RETURN 1");
const longer = plain.pipe(Surreal.withRequestTimeout("2 minutes"));
const unlimited = Surreal.withRequestTimeout("none")(plain);
const served = Effect.flatMap(Effect.service(Surreal), (connection) => connection.version).pipe(
    Surreal.withRequestTimeout(30_000),
);

export type RequestTimeoutChannels = [
    Assert<Types.Equals<Effect.Success<typeof longer>, Effect.Success<typeof plain>>>,
    Assert<Types.Equals<Effect.Error<typeof longer>, Effect.Error<typeof plain>>>,
    Assert<Types.Equals<Effect.Services<typeof longer>, Effect.Services<typeof plain>>>,
    Assert<Types.Equals<typeof unlimited, typeof plain>>,
    Assert<Types.Equals<Effect.Services<typeof served>, Surreal>>,
    Assert<Types.Equals<RequestTimeoutLimit, Duration.Input | "none">>,
];

// @ts-expect-error a limit is a duration or "none": `0` of 2.2.2 is "none" here, and a word is not one
Surreal.withRequestTimeout("never");

// @ts-expect-error a stream is not an effect: the limit is given to the effect of each call
Surreal.withRequestTimeout("1 second")(db.queryStream("RETURN 1"));

export const facade = [
    client.query("RETURN 1", undefined, { requestTimeout: "2 minutes" }),
    client.queryAnswers("RETURN 1", { requestTimeout: "none", timeout: 10 }),
];

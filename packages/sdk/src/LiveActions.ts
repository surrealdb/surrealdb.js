/**
 * The actions of a live query's events, as a list (2.2.2's `LIVE_ACTIONS`, kept by ruling), and
 * `LiveAction`, read from the list: the one place the actions are named (ruling 7). `LiveEvent`
 * takes its actions from `LiveAction`, and `SameActions` checks that it names them all.
 */
import type * as Types from "effect/Types";
import type { LiveEvent } from "./Live.ts";

export const LIVE_ACTIONS = Object.freeze(["CREATE", "UPDATE", "DELETE", "GAP"] as const);

/**
 * What an event says happened. 2.2.2's `KILLED` is not one: a query that ends ends its stream,
 * with `SurrealLiveClosedError`, whose `reason` says why.
 */
export type LiveAction = (typeof LIVE_ACTIONS)[number];

/** `true` only while `LiveEvent` gives every action of the list, and no other. */
export type SameActions = Types.Equals<LiveEvent<unknown>["action"], LiveAction>;

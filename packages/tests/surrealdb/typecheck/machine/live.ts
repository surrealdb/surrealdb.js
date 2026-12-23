/**
 * Type tests of live notifications (`packages/connection/src/live.ts`). Nothing here runs.
 *
 * The module is imported by path until the machine's contract exports it.
 */

import type * as Client from "@surrealdb/effect";
import type { Types } from "effect";
import type { LiveQueryId } from "../../../../connection/src/index.ts";
import {
    type BufferPolicy,
    bufferPolicy,
    defaultPolicy,
    type LiveEnd,
    type LiveEvent,
    type LiveOptions,
    openLive,
    type Pull,
} from "../../../../connection/src/live.ts";

declare const id: LiveQueryId;
declare const pull: Pull;
declare const someCapacity: number;
declare const event: LiveEvent;
declare const dropping: BufferPolicy<"dropping">;

/** Each way a live stream ends here is a reason of the client's `SurrealLiveClosedError`. */
export const endsAreReasons: Types.Equals<
    Extract<Client.SurrealLiveClosedError["reason"], LiveEnd>,
    LiveEnd
> = true;

// ---- What is allowed.

export const allowed = {
    literal: bufferPolicy(64, "sliding"),
    unknownAtCompileTime: bufferPolicy(someCapacity, "dropping"),
    defaults: openLive().subscribe(id, defaultPolicy()),
    staging: { staging: dropping } satisfies LiveOptions,
    firstOfABatch: pull.kind === "events" ? pull.events[0].value : undefined,
};

// ---- What must not compile.

// @ts-expect-error a buffer holds at least one event
bufferPolicy(0, "fail");

// @ts-expect-error a capacity is not negative
bufferPolicy(-8, "fail");

// @ts-expect-error a capacity is a whole number of events
bufferPolicy(2.5, "fail");

// @ts-expect-error a buffer does one of three things when full
bufferPolicy(8, "block");

/** A policy is made by `bufferPolicy`, which checks it. */
// @ts-expect-error an object with a policy's fields is not one: it has no private field
export const forgedPolicy: BufferPolicy = { capacity: 0, overflow: "fail", genuine: true };

/** Staging cannot fail a stream that has no reader yet. */
// @ts-expect-error staging drops the oldest or the newest; it does not fail
export const failingStaging: LiveOptions = { staging: defaultPolicy() };

/** A batch of events is never empty. */
// @ts-expect-error a pull of events has at least one
export const emptyBatch: Pull = { kind: "events", events: [], dropped: 0 };

/** The end comes alone: it is reported only once nothing is buffered. */
// @ts-expect-error an end carries no events
export const endWithEvents: Pull = { kind: "end", reason: "killed", dropped: 0, events: [event] };

/** An event is a change to a record; the end of the query is not an event. */
// @ts-expect-error `KILLED` ends the stream and is not delivered as an event
export const killedEvent: LiveEvent = { queryId: id, action: "KILLED" };

/** A reader is named by the id of its query, not by text. */
// @ts-expect-error a plain string is not the id of a live query
openLive().pull("00000000-0000-7000-8000-000000000001");

/**
 * Type tests of live queries as `Live.ts` implements them (decisions 13, 29, 30 and 35). Nothing
 * here runs.
 *
 * The session gains `live` and `liveOf` from `liveOn`, so what it gains must be exactly the type
 * `Session` declares. The rest is what a caller of a live query can and cannot write.
 */
import type { RecordId, Table } from "@surrealdb/sqon";
import { type Effect, Schema, type Scope, type Stream, type Types } from "effect";
import type { BoundQuery } from "../../../../sdk/src/BoundQuery.ts";
import type { LiveQueryId } from "../../../../sdk/src/Brand.ts";
import type * as Capability from "../../../../sdk/src/Capability.ts";
import type {
    CallFailure,
    SurrealDecodeError,
    SurrealLiveClosedError,
} from "../../../../sdk/src/errors.ts";
import {
    type LiveAction,
    type LiveEvent,
    type LiveHandle,
    type LiveOperations,
    type LiveResource,
    liveOn,
} from "../../../../sdk/src/Live.ts";
import type { LIVE_ACTIONS, SameActions } from "../../../../sdk/src/LiveActions.ts";
import type { Session } from "../../../../sdk/src/Session.ts";
import type { SessionRoute } from "../../../../sdk/src/Transaction.ts";

declare const route: SessionRoute;
declare const person: Table;
declare const id: LiveQueryId;
const { live, liveOf } = liveOn(route);

// ---------------------------------------------------------------------------------------------
// What the session gains is what it declares
// ---------------------------------------------------------------------------------------------

export const liveIsTheSessionsShape: Types.Equals<LiveOperations["live"], Session["live"]> = true;
export const liveOfIsTheSessionsShape: Types.Equals<LiveOperations["liveOf"], Session["liveOf"]> =
    true;

// ---------------------------------------------------------------------------------------------
// The channels of a live query and of its events
// ---------------------------------------------------------------------------------------------

const Person = Schema.Struct({ name: Schema.String });
const plain = live(person);
const decoded = live(person, { decoder: Person, buffer: { capacity: 16, strategy: "sliding" } });
const attached = liveOf(id, { decoder: Person });

export const registrationFails: Types.Equals<Effect.Error<typeof plain>, CallFailure> = true;
export const registrationNeeds: Types.Equals<
    Effect.Services<typeof plain>,
    Scope.Scope | Capability.Live
> = true;
export const attachedNeeds: Types.Equals<
    Effect.Services<typeof attached>,
    Scope.Scope | Capability.Live
> = true;

type EventsOf<H> = H extends LiveHandle<infer _A, infer _E, infer _R> ? H["events"] : never;
type Plain = EventsOf<Effect.Success<typeof plain>>;
type Decoded = EventsOf<Effect.Success<typeof decoded>>;

// Without a decoder an event's value is `unknown` and its stream ends only with the query's end.
export const undecodedValue: Types.Equals<Stream.Success<Plain>, LiveEvent<unknown>> = true;
export const undecodedEnd: Types.Equals<Stream.Error<Plain>, SurrealLiveClosedError> = true;
// With one, the value is the decoder's type, and a value that does not fit can end it too.
export const decodedValue: Types.Equals<
    Stream.Success<Decoded>,
    LiveEvent<{ readonly name: string }>
> = true;
export const decodedEnd: Types.Equals<
    Stream.Error<Decoded>,
    SurrealLiveClosedError | SurrealDecodeError
> = true;

// ---------------------------------------------------------------------------------------------
// What does not compile
// ---------------------------------------------------------------------------------------------

// @ts-expect-error the id of a live query is a brand: a plain string from anywhere is not one
export const plainId = liveOf("018f0f4e-0000-7000-8000-000000000001");

// @ts-expect-error liveOf attaches to a query someone else registered: it is never restarted
export const restartAttachedQuery = liveOf(id, { restart: true });

// @ts-expect-error a full buffer fails, slides or drops: it does not wait for the reader
export const blockingBuffer = live(person, { buffer: { capacity: 8, strategy: "suspend" } });

declare const event: LiveEvent<unknown>;
if (event.action === "GAP") {
    // @ts-expect-error a GAP marks events that were lost: it has no record and no value
    event.id satisfies RecordId;
}

declare const handle: LiveHandle<unknown>;
declare const chosen: Effect.Effect<LiveQueryId>;
// @ts-expect-error the id is the SDK's to change, on a restart: the caller reads and watches it
handle.id.current = chosen;

// ---------------------------------------------------------------------------------------------
// What `live` builds: the selection of 2.2.2's builder as options (`LiveQueryFields`)
// ---------------------------------------------------------------------------------------------

declare const where: BoundQuery;
declare const record: RecordId;
export const fields = live(person, { select: { fields: ["name", "age"] }, where });
export const value = live(person, { select: { value: "name" }, fetch: ["friends"] });
export const diff = live(record, { select: "diff", decoder: Person, restart: true });
// What the options of `live` add changes nothing of what it fails with or needs.
export const selectionFails: Types.Equals<Effect.Error<typeof fields>, CallFailure> = true;
export const selectionNeeds: Types.Equals<
    Effect.Services<typeof value>,
    Scope.Scope | Capability.Live
> = true;

// @ts-expect-error a selection is the named fields or one field's value, not both
export const fieldsAndValue = live(person, { select: { fields: ["name"], value: "name" } });

// @ts-expect-error a selection of fields names at least one: none would select nothing
export const noFields = live(person, { select: { fields: [] } });

// @ts-expect-error a condition is a query of its own, from `expr` or `surql`, never text spliced in
export const textCondition = live(person, { where: "age > 18" });

// @ts-expect-error a live query is of a table or a record, not of what a plain string names
export const plainResource = live("person");

// What an event says happened: 2.2.2's `KILLED` is the end of the stream, not an event.
export const actions: Types.Equals<LiveAction, "CREATE" | "UPDATE" | "DELETE" | "GAP"> = true;
// @ts-expect-error a query that was killed ends its stream with SurrealLiveClosedError
export const killedAction: LiveAction = "KILLED";

// What `live` watches.
export const resources: Types.Equals<LiveResource, Table | RecordId> = true;

// @ts-expect-error a live query runs as its session: it is not made as someone else
export const liveAs = live(person, { as: "token" });

// Ruling 7: `LIVE_ACTIONS` is exported, and names exactly the actions of `LiveAction`.

export const actionsAgree: SameActions = true;
// @ts-expect-error `KILLED` is 2.2.2's action, which 3.0's `LiveEvent` does not have
export const killedListed: (typeof LIVE_ACTIONS)[number] = "KILLED";

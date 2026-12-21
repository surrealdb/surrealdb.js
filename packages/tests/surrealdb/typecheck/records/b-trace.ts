/**
 * A statement's `QueryTrace` is read-only (row `QueryTrace` of `v3/PARITY.md`): none of its seven
 * parts can be written, no list in it can be added to, and no entry of a list changed. Nothing
 * here runs.
 */

import type {
    QueryTrace,
    TraceKind,
    TraceLink,
    TraceReference,
    TraceRelation,
} from "@surrealdb/effect";
import type { RecordId, Uuid } from "@surrealdb/sqon";

declare const record: RecordId;
declare const id: Uuid;
declare const kind: TraceKind;

export const eachPartReadOnly = (trace: QueryTrace) => {
    // @ts-expect-error the edges a statement walked cannot be written
    trace.relations = [];
    // @ts-expect-error the references a statement walked cannot be written
    trace.references = [];
    // @ts-expect-error the links a statement read through cannot be written
    trace.links = [];
    // @ts-expect-error the variables a statement bound cannot be written
    trace.variables = {};
    // @ts-expect-error the live queries a statement started cannot be written
    trace.subscriptions = [];
    // @ts-expect-error whether a trace is partial cannot be written
    trace.partial = true;
    // @ts-expect-error the kinds a server stopped recording cannot be written
    trace.truncated = [];
};

export const noListGrows = (trace: QueryTrace) => {
    // @ts-expect-error the list of edges cannot be added to
    trace.relations?.push({ edge: record });
    // @ts-expect-error the list of live queries cannot be added to
    trace.subscriptions?.push(id);
    // @ts-expect-error the list of truncated kinds cannot be added to
    trace.truncated?.push(kind);
};

export const noEntryChanges = (
    relation: TraceRelation,
    reference: TraceReference,
    link: TraceLink,
    trace: QueryTrace,
) => {
    // @ts-expect-error an edge's record cannot be changed
    relation.edge = record;
    // @ts-expect-error a reference's referrer cannot be changed
    reference.referrer = record;
    // @ts-expect-error a link's field cannot be changed
    link.field = "other";
    if (trace.variables !== undefined) {
        // @ts-expect-error a variable the statement bound cannot be changed
        trace.variables.name = 1;
    }
};

/** The control: each part is read. */
export const read = (trace: QueryTrace) =>
    [
        trace.relations?.[0]?.edge,
        trace.references?.[0]?.referenced,
        trace.links?.[0]?.target,
        trace.variables?.name,
        trace.subscriptions?.[0],
        trace.partial,
        trace.truncated?.[0],
    ] as const;

/**
 * What a query reports about the graph its statements walked, when it is asked to: SurrealDB 4.0
 * or later (`query-trace`). The types are 2.2.2's (`sdk/src/types/trace.ts`), read-only.
 *
 * A trace is read off the wire, where its entries are tuples. Only what is what it says is kept:
 * an end of an edge, a referrer or a target that is not a `RecordId` is not given under a type
 * that says it is one, and a part with nothing in it is left out. 2.2.2 cast each entry to its
 * type without a check.
 */
import { RecordId, Uuid } from "@surrealdb/sqon";

/** The kinds of trace, in the order the server takes them. */
export const TRACE_KINDS = [
    "relations",
    "references",
    "links",
    "variables",
    "subscriptions",
] as const;

/**
 * A kind of trace a query can be asked for: the edges a lookup walked (`relations`), the
 * references a `<~` lookup walked (`references`), the record links the result read through
 * (`links`), what each top-level `LET` bound (`variables`) and the live queries the statement
 * started (`subscriptions`).
 */
export type TraceKind = (typeof TRACE_KINDS)[number];

/** An edge a lookup walked. An end is absent where the session cannot read it. */
export interface TraceRelation {
    readonly in?: RecordId;
    readonly edge: RecordId;
    readonly out?: RecordId;
}

/** A reference a `<~` lookup walked. The record holding the field is the referrer. */
export interface TraceReference {
    readonly referrer: RecordId;
    readonly referenced: RecordId;
}

/** A record link the result read through: `field` of `record` pointed at `target`. */
export interface TraceLink {
    readonly record: RecordId;
    readonly field: string;
    readonly target: RecordId;
}

/**
 * What a statement reported about the graph it walked, for the kinds asked for. A part is left
 * out when there is nothing in it. Entries can repeat: `dedupeTrace` drops the repeats.
 */
export interface QueryTrace {
    readonly relations?: ReadonlyArray<TraceRelation>;
    readonly references?: ReadonlyArray<TraceReference>;
    readonly links?: ReadonlyArray<TraceLink>;
    /** What each top-level `LET` of the statement bound, by name. */
    readonly variables?: Readonly<Record<string, unknown>>;
    /** The live queries the statement started. */
    readonly subscriptions?: ReadonlyArray<Uuid>;
    /**
     * A lookup or link fed the result through a position that is not traced, such as a function
     * argument, so what was reported may not be everything that contributed.
     */
    readonly partial?: true;
    /** The kinds whose recording stopped at a limit of the server. */
    readonly truncated?: ReadonlyArray<TraceKind>;
}

/** The kinds a call asks for, in the server's order and without repeats. None asks for all. */
export const traceKindsOf = (kinds: ReadonlyArray<TraceKind>): ReadonlyArray<TraceKind> => {
    const asked: ReadonlyArray<TraceKind> = kinds.length > 0 ? kinds : TRACE_KINDS;
    return TRACE_KINDS.filter((kind) => asked.includes(kind));
};

const isFields = (value: unknown): value is Readonly<Record<string, unknown>> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** The tuples of one part of a wire trace. */
const tuples = (part: unknown): ReadonlyArray<ReadonlyArray<unknown>> =>
    Array.isArray(part) ? part.filter((entry) => Array.isArray(entry)) : [];

const recordOf = (value: unknown): RecordId | undefined =>
    value instanceof RecordId ? value : undefined;

const isTraceKind = (value: unknown): value is TraceKind =>
    TRACE_KINDS.some((kind) => kind === value);

/** Reads the trace of a statement off the wire. Anything that is not one, or is empty, is none. */
export const readTrace = (raw: unknown): QueryTrace | undefined => {
    if (!isFields(raw)) return undefined;
    const relations = tuples(raw.relations).flatMap(([from, edge, to]): Array<TraceRelation> => {
        const walked = recordOf(edge);
        if (walked === undefined) return [];
        const start = recordOf(from);
        const end = recordOf(to);
        return [
            {
                ...(start === undefined ? {} : { in: start }),
                edge: walked,
                ...(end === undefined ? {} : { out: end }),
            },
        ];
    });
    const references = tuples(raw.references).flatMap(([from, to]): Array<TraceReference> => {
        const referrer = recordOf(from);
        const referenced = recordOf(to);
        return referrer === undefined || referenced === undefined ? [] : [{ referrer, referenced }];
    });
    const links = tuples(raw.links).flatMap(([from, field, to]): Array<TraceLink> => {
        const record = recordOf(from);
        const target = recordOf(to);
        return record === undefined || target === undefined || typeof field !== "string"
            ? []
            : [{ record, field, target }];
    });
    const variables =
        isFields(raw.variables) && Object.keys(raw.variables).length > 0
            ? Object.freeze({ ...raw.variables })
            : undefined;
    const subscriptions = Array.isArray(raw.subscriptions)
        ? raw.subscriptions.filter((id): id is Uuid => id instanceof Uuid)
        : [];
    // A kind this version does not know is left out, as an unknown field of a frame is.
    const truncated = Array.isArray(raw.truncated) ? raw.truncated.filter(isTraceKind) : [];
    const trace: QueryTrace = {
        ...(relations.length === 0 ? {} : { relations }),
        ...(references.length === 0 ? {} : { references }),
        ...(links.length === 0 ? {} : { links }),
        ...(variables === undefined ? {} : { variables }),
        ...(subscriptions.length === 0 ? {} : { subscriptions }),
        ...(raw.partial === true ? { partial: true } : {}),
        ...(truncated.length === 0 ? {} : { truncated }),
    };
    return Object.keys(trace).length === 0 ? undefined : Object.freeze(trace);
};

/** The entries of `items`, each kept once, by `key`, in the order they first came. */
const unique = <T>(
    items: ReadonlyArray<T> | undefined,
    key: (item: T) => string,
): ReadonlyArray<T> | undefined => {
    if (items === undefined) return undefined;
    const seen = new Set<string>();
    return items.filter((item) => {
        const id = key(item);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
    });
};

/** A trace with each repeated entry kept once. The trace given is not changed. */
export const dedupeTrace = (trace: QueryTrace): QueryTrace => {
    const relations = unique(
        trace.relations,
        (r) =>
            `${r.in?.toString() ?? ""}\u0000${r.edge.toString()}\u0000${r.out?.toString() ?? ""}`,
    );
    const references = unique(
        trace.references,
        (r) => `${r.referrer.toString()}\u0000${r.referenced.toString()}`,
    );
    const links = unique(
        trace.links,
        (l) => `${l.record.toString()}\u0000${l.field}\u0000${l.target.toString()}`,
    );
    const subscriptions = unique(trace.subscriptions, (id) => id.toString());
    return Object.freeze({
        ...trace,
        ...(relations === undefined ? {} : { relations }),
        ...(references === undefined ? {} : { references }),
        ...(links === undefined ? {} : { links }),
        ...(subscriptions === undefined ? {} : { subscriptions }),
    });
};

/**
 * The traces a statement's chunks reported, read and joined in order into one, as 2.2.2's
 * `mergeTraces` joined a stream's frames: lists are put end to end and later variables win.
 * Nothing that is not a trace is kept, and no trace at all is `undefined`.
 */
export const mergeTraces = (raw: ReadonlyArray<unknown>): QueryTrace | undefined => {
    const read = raw.flatMap((one) => {
        const trace = readTrace(one);
        return trace === undefined ? [] : [trace];
    });
    return joinTraces(read);
};

/**
 * Traces already read, joined in order into one: lists are put end to end and later variables
 * win. None is `undefined`, and one is itself.
 */
export const joinTraces = (read: ReadonlyArray<QueryTrace>): QueryTrace | undefined => {
    if (read.length <= 1) return read[0];
    const joined = <T>(pick: (trace: QueryTrace) => ReadonlyArray<T> | undefined) => {
        const all = read.flatMap((trace) => pick(trace) ?? []);
        return all.length === 0 ? undefined : Object.freeze(all);
    };
    const relations = joined((trace) => trace.relations);
    const references = joined((trace) => trace.references);
    const links = joined((trace) => trace.links);
    const subscriptions = joined((trace) => trace.subscriptions);
    const truncated = joined((trace) => trace.truncated);
    const variables: Record<string, unknown> = {};
    for (const trace of read) Object.assign(variables, trace.variables);
    return Object.freeze({
        ...(relations === undefined ? {} : { relations }),
        ...(references === undefined ? {} : { references }),
        ...(links === undefined ? {} : { links }),
        ...(Object.keys(variables).length === 0 ? {} : { variables: Object.freeze(variables) }),
        ...(subscriptions === undefined ? {} : { subscriptions }),
        ...(read.some((trace) => trace.partial === true) ? { partial: true as const } : {}),
        ...(truncated === undefined ? {} : { truncated }),
    });
};

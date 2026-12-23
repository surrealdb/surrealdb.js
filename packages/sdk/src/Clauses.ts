/**
 * The clauses of the record operations, which 2.2.2 set with the methods of a builder
 * (`sdk/src/query/*.ts`) and 3.0 takes as fields of the options (decision 9).
 *
 * Every value is a binding, never text: a field name goes through `type::field` or
 * `type::fields`, a condition is a `BoundQuery` the caller built with `surql` or `expr`, and a
 * count is bound. Two clauses are written as SurrealQL words: `RETURN`, from a fixed table, and
 * `TIMEOUT` (`serverTimeout`), from a `Duration` the codec made, refused otherwise before
 * anything is sent. It is named for the server so that it is not taken for the client's limit
 * on a call.
 *
 * How a record is written is one field of four, and the type allows only one of them: `content`,
 * `merge`, `replace` or `patch`. 2.2.2 kept the last builder method called.
 */
import {
    type DateTime,
    Duration,
    RecordId,
    type RecordIdRange,
    StringRecordId,
    type Table,
} from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import { BoundQuery, surql } from "./BoundQuery.ts";
import { SurrealEncodeError } from "./errors.ts";

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

/**
 * What `select`, `update`, `upsert` and `delete` act on: a table, one record by its id or by the
 * text of its id, or a range of ids. One record answers with the record, the others with a list.
 */
export type RecordTarget = Table | RecordId | StringRecordId | RecordIdRange;

/** What `create` makes: a record of a table, or the record of an id. */
export type CreateTarget = Table | RecordId | StringRecordId;

/** What a write answers with: nothing, `null`, the change, or the record before or after it. */
export type Output = "none" | "null" | "diff" | "before" | "after";

/** The SurrealQL of each output. A table, so an output that is not one does not compile. */
const outputs = Object.freeze({
    none: "NONE",
    null: "NULL",
    diff: "DIFF",
    before: "BEFORE",
    after: "AFTER",
} as const satisfies { readonly [Key in Output]: string });

/** One operation of a JSON Patch (RFC 6902), and SurrealDB's `change`, as 2.2.2 has them. */
export type AddPatch = {
    readonly op: "add";
    readonly path: string;
    readonly value: unknown;
};
export type RemovePatch = { readonly op: "remove"; readonly path: string };
export type ReplacePatch = {
    readonly op: "replace";
    readonly path: string;
    readonly value: unknown;
};
/** A text diff applied to a string field. */
export type ChangePatch = {
    readonly op: "change";
    readonly path: string;
    readonly value: string;
};
export type CopyPatch = { readonly op: "copy"; readonly path: string; readonly from: string };
export type MovePatch = { readonly op: "move"; readonly path: string; readonly from: string };
export type TestPatch = {
    readonly op: "test";
    readonly path: string;
    readonly value: unknown;
};
export type Patch =
    | AddPatch
    | RemovePatch
    | ReplacePatch
    | ChangePatch
    | CopyPatch
    | MovePatch
    | TestPatch;

/** How a record is written: by the one field present. */
export type Mutation = "content" | "merge" | "replace" | "patch";

/** The value each way of writing takes. */
interface MutationValues {
    readonly content: unknown;
    readonly merge: unknown;
    readonly replace: unknown;
    readonly patch: ReadonlyArray<Patch>;
}

/** `M` written, and every other way of writing absent. */
export type Writing<M extends Mutation> = { readonly [K in M]: MutationValues[K] } & {
    readonly [K in Exclude<Mutation, M>]?: never;
};

/** Nothing written: every way of writing absent. */
export type NoWriting = { readonly [K in Mutation]?: never };

/** The clauses every write can have. */
export interface WriteClauses {
    /** What the statement answers with. The default is the record after the write. */
    readonly output?: Output;
    /**
     * How long the server may spend on the statement before it fails it: SurrealQL's `TIMEOUT`.
     * Not the client's limit on the call, which is `requestTimeout` and `Effect.timeout`.
     */
    readonly serverTimeout?: Duration;
}

/** `SELECT`'s clauses. */
export interface SelectClauses {
    /** The fields to select, by name. All of them when absent. */
    readonly fields?: ReadonlyArray<string>;
    /** One field, selected as its value alone: `SELECT VALUE`. Not with `fields`. */
    readonly value?: string;
    /** A condition, built with `surql` or `expr`. */
    readonly where?: BoundQuery;
    readonly start?: number;
    readonly limit?: number;
    /** The fields whose records are fetched in place of their ids. */
    readonly fetch?: ReadonlyArray<string>;
    /** The record as it was at this time, on a store that keeps versions. */
    readonly version?: DateTime;
    /** SurrealQL's `TIMEOUT`: see `WriteClauses`. */
    readonly serverTimeout?: Duration;
}

/** `UPDATE` and `UPSERT` can have a condition beside the write's clauses. */
export interface ConditionClauses extends WriteClauses {
    readonly where?: BoundQuery;
}

/** `CREATE` can be given a version beside the write's clauses. */
export interface CreateClauses extends WriteClauses {
    readonly version?: DateTime;
}

/** `INSERT`'s clauses. */
export interface InsertClauses extends WriteClauses {
    /** Insert edges: each record has `in` and `out`. */
    readonly relation?: boolean;
    /** A record whose id exists already is left as it is, and not an error. */
    readonly ignore?: boolean;
    readonly version?: DateTime;
}

/** The clauses as the one implementation reads them. */
export interface AnyClauses {
    readonly fields?: ReadonlyArray<string> | undefined;
    readonly value?: string | undefined;
    readonly where?: BoundQuery | undefined;
    readonly start?: number | undefined;
    readonly limit?: number | undefined;
    readonly fetch?: ReadonlyArray<string> | undefined;
    readonly version?: DateTime | undefined;
    readonly serverTimeout?: Duration | undefined;
    readonly output?: Output | undefined;
    readonly relation?: boolean | undefined;
    readonly ignore?: boolean | undefined;
    readonly content?: unknown;
    readonly merge?: unknown;
    readonly replace?: unknown;
    readonly patch?: ReadonlyArray<Patch> | undefined;
}

// ---------------------------------------------------------------------------------------------
// Writing the clauses
// ---------------------------------------------------------------------------------------------

/** `ONLY` for a record, so that its answer is the record and not a list of one. */
export const only = (what: RecordTarget): BoundQuery =>
    what instanceof RecordId || what instanceof StringRecordId
        ? surql`ONLY ${what}`
        : surql`${what}`;

/** Appends `piece` when `when` holds. */
const also = (query: BoundQuery, when: boolean, piece: () => BoundQuery): BoundQuery =>
    when ? surql`${query} ${piece()}` : query;

/**
 * `TIMEOUT` and its duration, as SurrealQL words: a duration cannot be bound there. Only a
 * `Duration` the codec made is written, so its text is the codec's; anything else is refused.
 */
const timeoutOf = (
    query: BoundQuery,
    timeout: Duration | undefined,
): Effect.Effect<BoundQuery, SurrealEncodeError> => {
    if (timeout === undefined) return Effect.succeed(query);
    if (!(timeout instanceof Duration)) {
        return Effect.fail(
            new SurrealEncodeError({ path: "serverTimeout", cause: { reason: "not-a-duration" } }),
        );
    }
    // The codec's own text, never a subclass's: `toString` can be overridden (N09).
    const text = Duration.prototype.toString.call(timeout);
    return Effect.succeed(surql`${query} ${new BoundQuery(`TIMEOUT ${text}`)}`);
};

/** `RETURN` and its output, from the table. An output not in it is refused. */
const outputOf = (
    query: BoundQuery,
    output: Output | undefined,
): Effect.Effect<BoundQuery, SurrealEncodeError> => {
    if (output === undefined) return Effect.succeed(query);
    if (!Object.hasOwn(outputs, output)) {
        return Effect.fail(
            new SurrealEncodeError({ path: "output", cause: { reason: "unknown-output", output } }),
        );
    }
    return Effect.succeed(surql`${query} ${new BoundQuery(`RETURN ${outputs[output]}`)}`);
};

/** The way of writing the options hold, and its value: the first present, in a fixed order. */
const writingOf = (
    clauses: AnyClauses | undefined,
): { readonly word: string; readonly value: unknown } | undefined => {
    if (clauses === undefined) return undefined;
    if (clauses.content !== undefined) return { word: "CONTENT", value: clauses.content };
    if (clauses.merge !== undefined) return { word: "MERGE", value: clauses.merge };
    if (clauses.replace !== undefined) return { word: "REPLACE", value: clauses.replace };
    if (clauses.patch !== undefined) return { word: "PATCH", value: clauses.patch };
    return undefined;
};

/** `SELECT` with its clauses, in the order SurrealQL takes them. */
export const selectOf = (
    what: RecordTarget,
    clauses: AnyClauses | undefined,
): Effect.Effect<BoundQuery, SurrealEncodeError> => {
    const c = clauses ?? {};
    const projection =
        c.value !== undefined
            ? surql`VALUE type::field(${c.value})`
            : c.fields !== undefined
              ? surql`type::fields(${c.fields})`
              : new BoundQuery("*");
    let query = surql`SELECT ${projection} FROM ${only(what)}`;
    query = also(query, c.where !== undefined, () => surql`WHERE ${c.where}`);
    query = also(query, c.start !== undefined, () => surql`START ${c.start}`);
    query = also(query, c.limit !== undefined, () => surql`LIMIT ${c.limit}`);
    query = also(query, c.fetch !== undefined, () => surql`FETCH type::fields(${c.fetch})`);
    query = also(query, c.version !== undefined, () => surql`VERSION ${c.version}`);
    return timeoutOf(query, c.serverTimeout);
};

/** `CREATE`, `UPSERT` or `UPDATE` with the way of writing and the clauses. */
export const writeOf = (
    verb: "CREATE" | "UPSERT" | "UPDATE",
    what: RecordTarget,
    clauses: AnyClauses | undefined,
): Effect.Effect<BoundQuery, SurrealEncodeError> => {
    const c = clauses ?? {};
    const writing = writingOf(clauses);
    let query = surql`${new BoundQuery(verb)} ${only(what)}`;
    if (writing !== undefined) {
        query = surql`${query} ${new BoundQuery(writing.word)} ${writing.value}`;
    }
    query = also(query, verb !== "CREATE" && c.where !== undefined, () => surql`WHERE ${c.where}`);
    return Effect.flatMap(outputOf(query, c.output), (returned) =>
        timeoutOf(
            also(
                returned,
                verb === "CREATE" && c.version !== undefined,
                () => surql`VERSION ${c.version}`,
            ),
            c.serverTimeout,
        ),
    );
};

/** `INSERT` with its clauses. */
export const insertOf = (
    into: Table | undefined,
    clauses: AnyClauses,
): Effect.Effect<BoundQuery, SurrealEncodeError> => {
    let query = new BoundQuery("INSERT");
    query = also(query, clauses.relation === true, () => new BoundQuery("RELATION"));
    query = also(query, clauses.ignore === true, () => new BoundQuery("IGNORE"));
    // Without a table, each record names its own by its id.
    query =
        into === undefined
            ? surql`${query} ${clauses.content}`
            : surql`${query} INTO ${into} ${clauses.content}`;
    return Effect.flatMap(outputOf(query, clauses.output), (returned) =>
        timeoutOf(
            also(returned, clauses.version !== undefined, () => surql`VERSION ${clauses.version}`),
            clauses.serverTimeout,
        ),
    );
};

/**
 * `DELETE` with its clauses. Unless another output is asked for, it answers with what it deleted,
 * `RETURN BEFORE`, as 2.2.2's `delete` did (`sdk/src/api/queryable.ts:655-658`): the server's own
 * default for `DELETE` answers nothing.
 */
export const deleteOf = (
    what: RecordTarget,
    clauses: AnyClauses | undefined,
): Effect.Effect<BoundQuery, SurrealEncodeError> =>
    Effect.flatMap(outputOf(surql`DELETE ${only(what)}`, clauses?.output ?? "before"), (returned) =>
        timeoutOf(returned, clauses?.serverTimeout),
    );

/** `RELATE` with its content and clauses. */
export const relateOf = (
    from: RecordId | ReadonlyArray<RecordId>,
    edge: Table | RecordId,
    to: RecordId | ReadonlyArray<RecordId>,
    clauses: AnyClauses | undefined,
): Effect.Effect<BoundQuery, SurrealEncodeError> => {
    // A list on either side makes many edges, so the answer is a list: no `ONLY`, as in 2.2.2.
    let query =
        Array.isArray(from) || Array.isArray(to)
            ? surql`RELATE ${from}->${edge}->${to}`
            : surql`RELATE ONLY ${from}->${edge}->${to}`;
    query = also(query, clauses?.content !== undefined, () => surql`CONTENT ${clauses?.content}`);
    return Effect.flatMap(outputOf(query, clauses?.output), (returned) =>
        timeoutOf(returned, clauses?.serverTimeout),
    );
};

/**
 * The spans of the public operations.
 *
 * Each public operation is defined with `operation(name)`, which is `Effect.fn` with the span's
 * name and its fixed attributes: so every operation has a span, named from one list, and its kind
 * is `client`. What a span says about one call is added with `annotate`, which takes the SDK's own
 * values and writes the attributes itself.
 *
 * No attribute can hold a binding, a record's content, a credential or an answer. A span is read
 * by whoever runs the tracing backend, which is not the database's access control, and a value a
 * caller sends may be personal data. So `annotate` takes no free-form record: it takes a table or
 * a record id, a namespace, a database and a count, and reads only their names. The type test
 * `packages/tests/surrealdb/typecheck/client/telemetry.ts` proves that no field of what it takes can
 * carry an arbitrary value. The text of a query is not recorded either, since a caller may have
 * written a value into it instead of binding it.
 *
 * The attribute names follow OpenTelemetry's conventions for database clients.
 */
import { RecordId, RecordIdRange, type StringRecordId, Table } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import type { Database, Namespace } from "./Brand.ts";

/** Every public operation that has a span: one list, so a name cannot be misspelt. */
export const operationNames = [
    "query",
    "queryRows",
    "queryAnswers",
    "gqlAnswers",
    "queryTraced",
    "queryStream",
    "execute",
    "select",
    "create",
    "upsert",
    "update",
    "insert",
    "delete",
    "relate",
    "run",
    "api",
    "auth",
    "use",
    "set",
    "unset",
    "signin",
    "signup",
    "authenticate",
    "refresh",
    "invalidate",
    "reset",
    "revoke",
    "pgsql",
    "mysql",
    "fork",
    "gql",
    "transaction",
    "withTransaction",
    "live",
    "liveOf",
    "newSession",
    "version",
    "health",
    "import",
    "export",
    "exportModel",
] as const;
export type OperationName = (typeof operationNames)[number];

/** The name of an operation's span. */
export type SpanName<Name extends OperationName = OperationName> = `surrealdb.${Name}`;

export const spanName = <Name extends OperationName>(name: Name): SpanName<Name> =>
    `surrealdb.${name}`;

/**
 * The attributes a span may carry, by name. Each holds a name or a count, never a value. A type
 * alias, not an interface, so that it is a record of attributes to the tracer.
 */
export type SpanAttributes = {
    readonly "db.system.name": "surrealdb";
    readonly "db.operation.name": OperationName;
    readonly "db.namespace"?: Namespace;
    readonly "surrealdb.database"?: Database;
    readonly "db.collection.name"?: string;
    readonly "db.operation.batch.size"?: number;
};

/**
 * Defines a public operation: `Effect.fn` with the operation's span name, the kind `client` and
 * the fixed attributes. Use it as `Effect.fn` is used:
 *
 * ```ts
 * const select = operation("select")(function* (what: Table | RecordId) { ... });
 * ```
 */
export const operation = <Name extends OperationName>(name: Name) => {
    const attributes: SpanAttributes = {
        "db.system.name": "surrealdb",
        "db.operation.name": name,
    };
    return Effect.fn(spanName(name), { kind: "client", attributes });
};

/** What one call may say about itself on its span. */
export interface SpanTarget {
    /**
     * The table the call reads or writes. A record id or a range gives its table, never its id;
     * the text of a record id is not read, so it gives nothing.
     */
    readonly target?: Table | RecordId | RecordIdRange | StringRecordId;
    readonly namespace?: Namespace;
    readonly database?: Database;
    /** How many queries a batch sends, as `transaction([...])` does. */
    readonly statements?: number;
}

/** The attributes of one call, read from its target. Only names and counts are read. */
export const attributesOf = (target: SpanTarget): Partial<SpanAttributes> => {
    const table =
        target.target instanceof RecordId || target.target instanceof RecordIdRange
            ? target.target.table.name
            : target.target instanceof Table
              ? target.target.name
              : undefined;
    return {
        ...(table === undefined ? {} : { "db.collection.name": table }),
        ...(target.namespace === undefined ? {} : { "db.namespace": target.namespace }),
        ...(target.database === undefined ? {} : { "surrealdb.database": target.database }),
        ...(target.statements === undefined
            ? {}
            : { "db.operation.batch.size": target.statements }),
    };
};

/** Adds what one call says about itself to the current span. Does nothing outside a span. */
export const annotate = (target: SpanTarget): Effect.Effect<void> =>
    Effect.annotateCurrentSpan(attributesOf(target));

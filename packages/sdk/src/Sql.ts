/**
 * PostgreSQL and MySQL text, run by the server's `pgsql` and `mysql` methods on a session, with
 * its namespace, database, variables and authentication. SurrealDB 4.0 or later
 * (`sql-dialects`). The types are those of 2.2.2 (`sdk/src/types/sql.ts`), read-only.
 *
 * The answer holds one entry per SQL statement, and a statement that fails is an `ERR` entry
 * that carries its SQLSTATE: the call itself still succeeds. A row is not decoded: it is
 * `unknown` (decision 10).
 */
import * as Effect from "effect/Effect";
import { SurrealProtocolError } from "./errors.ts";

/** The two dialects, and the RPC method of each. */
export type SqlDialect = "pgsql" | "mysql";

/** One entry of a batch: a statement text, with variables that win over the call's own. */
export interface SqlBatchEntry {
    readonly text: string;
    readonly vars?: Readonly<Record<string, unknown>>;
}

/**
 * The statements of a call: a text, which may hold several statements separated by `;`, or a
 * batch of texts and entries run in order. A failing entry of a batch does not stop the ones
 * after it.
 */
export type SqlStatements = string | ReadonlyArray<string | SqlBatchEntry>;

/** How the server runs the statements and shapes the rows. Every field is optional. */
export interface SqlOptions {
    /** Variables for every statement, over those of the session. */
    readonly variables?: Readonly<Record<string, unknown>>;
    /** Describe the last statement of each entry instead of running it. */
    readonly describe?: boolean;
    /** Rows keyed by column name (the default), or arrays in column order. */
    readonly rowMode?: "object" | "array";
    /** Values as the engine returns them (the default), or each as its text-protocol form. */
    readonly valueMode?: "native" | "text";
    /** Run every statement in one transaction, which commits only if all of them succeed. */
    readonly atomic?: boolean;
    /** The isolation level of an atomic call's transaction. */
    readonly isolation?: "snapshot" | "serializable";
    /** Run an atomic call's transaction read-only. */
    readonly readOnly?: boolean;
}

/** The type of a column or a parameter, as the dialect names it. */
export interface SqlType {
    /**
     * Its name, or `null` for a column the server gives no type: a 4.0.0 server names an untyped
     * column's type `null`, which 2.2.2 passed on as it came.
     */
    readonly name: string | null;
    readonly oid?: number;
    readonly mysql_type?: number;
}

/** A column of a statement's result, in projection order. */
export interface SqlColumn {
    readonly name: string;
    readonly type: SqlType;
    /** Always `null`: the server does not know. */
    readonly nullable: boolean | null;
    /** The table of a plain table column, else `null`. */
    readonly table: string | null;
    /** The column of a plain table column, else `null`. */
    readonly column: string | null;
}

/** The command tag and counts of a statement that ran. */
export interface SqlCommand {
    /** The dialect's command tag, such as `SELECT 1` or `INSERT 0 2` for PostgreSQL. */
    readonly tag: string;
    /** The rows read or written, or `null` for a statement with no count. */
    readonly rows_affected: number | null;
    readonly last_insert_id: null;
    readonly warnings: number;
}

/** The error of a statement that failed. The call itself succeeds. */
export interface SqlError {
    readonly message: string;
    readonly severity: string;
    /** The five-character SQLSTATE. */
    readonly sqlstate: string;
    /** The MySQL error number, `null` for PostgreSQL. */
    readonly errno: number | null;
    /** The 1-based character offset a parse error names, else `null`. */
    readonly position?: number | null;
}

/** A statement that ran, or was described. */
export interface SqlStatementOk {
    readonly status: "OK";
    readonly time?: string;
    readonly command?: SqlCommand;
    /** `null` for a described projection whose columns are known only from its rows. */
    readonly columns: ReadonlyArray<SqlColumn> | null;
    /** Absent for a described statement. Not decoded. */
    readonly rows?: ReadonlyArray<unknown>;
    /** Set on the entries of an atomic call that ran, and were then rolled back. */
    readonly rolled_back?: boolean;
}

/** A statement that failed, or was not run because an earlier one failed. */
export interface SqlStatementErr {
    readonly status: "ERR";
    readonly error: SqlError;
}

export type SqlStatementResult = SqlStatementOk | SqlStatementErr;

/** The answer of a `pgsql` or `mysql` call, with one entry per SQL statement. */
export interface SqlResult {
    readonly statements: ReadonlyArray<SqlStatementResult>;
    /** The parameters of the last described statement, for a `describe` call only. */
    readonly params?: ReadonlyArray<{ readonly type: SqlType }>;
    readonly transaction: {
        /** Whether the session holds a transaction, and for PostgreSQL whether it has failed. */
        readonly status: "idle" | "active" | "failed";
        /** Whether an atomic call's transaction committed. */
        readonly committed?: boolean;
    };
}

/** The parameters of a call, as 2.2.2 sends them: the variables only when needed. */
export const sqlParams = (
    statements: SqlStatements,
    options: SqlOptions | undefined,
): ReadonlyArray<unknown> => {
    if (options === undefined) return [statements];
    const { variables, ...rest } = options;
    return Object.keys(rest).length === 0
        ? variables === undefined
            ? [statements]
            : [statements, variables]
        : [statements, variables ?? null, rest];
};

const isFields = (value: unknown): value is Readonly<Record<string, unknown>> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** A value read from the server's answer, or `undefined` when it is not of its type. */
type Read<T> = T | undefined;

const isString = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number => typeof value === "number";
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const nullOr = <T>(value: unknown, is: (value: unknown) => value is T): value is T | null =>
    value === null || is(value);

/** Reads each item of a list, or `undefined` when one does not read. */
const listOf = <T>(value: unknown, read: (item: unknown) => Read<T>): Read<ReadonlyArray<T>> => {
    if (!Array.isArray(value)) return undefined;
    const items: Array<T> = [];
    for (const item of value) {
        const read_ = read(item);
        if (read_ === undefined) return undefined;
        items.push(read_);
    }
    return Object.freeze(items);
};

const readType = (value: unknown): Read<SqlType> => {
    if (!isFields(value) || !(isString(value.name) || value.name === null)) return undefined;
    if (value.oid !== undefined && !isNumber(value.oid)) return undefined;
    if (value.mysql_type !== undefined && !isNumber(value.mysql_type)) return undefined;
    return Object.freeze({
        name: value.name,
        ...(value.oid === undefined ? {} : { oid: value.oid }),
        ...(value.mysql_type === undefined ? {} : { mysql_type: value.mysql_type }),
    });
};

const readColumn = (value: unknown): Read<SqlColumn> => {
    if (!isFields(value) || !isString(value.name)) return undefined;
    const type = readType(value.type);
    if (type === undefined) return undefined;
    const { nullable, table, column } = value;
    if (!nullOr(nullable, isBoolean) || !nullOr(table, isString) || !nullOr(column, isString)) {
        return undefined;
    }
    return Object.freeze({ name: value.name, type, nullable, table, column });
};

const readCommand = (value: unknown): Read<SqlCommand> => {
    if (!isFields(value) || !isString(value.tag) || !isNumber(value.warnings)) return undefined;
    const { rows_affected } = value;
    if (!nullOr(rows_affected, isNumber) || value.last_insert_id !== null) return undefined;
    return Object.freeze({
        tag: value.tag,
        rows_affected,
        last_insert_id: null,
        warnings: value.warnings,
    });
};

const readError = (value: unknown): Read<SqlError> => {
    if (!isFields(value)) return undefined;
    const { message, severity, sqlstate, errno, position } = value;
    if (!isString(message) || !isString(severity) || !isString(sqlstate)) return undefined;
    if (!nullOr(errno, isNumber)) return undefined;
    if (position !== undefined && !nullOr(position, isNumber)) return undefined;
    return Object.freeze({
        message,
        severity,
        sqlstate,
        errno,
        ...(position === undefined ? {} : { position }),
    });
};

const readEntry = (value: unknown): Read<SqlStatementResult> => {
    if (!isFields(value)) return undefined;
    if (value.status === "ERR") {
        const error = readError(value.error);
        return error === undefined ? undefined : Object.freeze({ status: "ERR", error });
    }
    if (value.status !== "OK") return undefined;
    const columns = value.columns === null ? null : listOf(value.columns, readColumn);
    if (columns === undefined) return undefined;
    const command = value.command === undefined ? undefined : readCommand(value.command);
    if (value.command !== undefined && command === undefined) return undefined;
    const { time, rows, rolled_back } = value;
    if (time !== undefined && !isString(time)) return undefined;
    if (rows !== undefined && !Array.isArray(rows)) return undefined;
    if (rolled_back !== undefined && !isBoolean(rolled_back)) return undefined;
    return Object.freeze({
        status: "OK",
        columns,
        ...(time === undefined ? {} : { time }),
        ...(command === undefined ? {} : { command }),
        ...(rows === undefined ? {} : { rows: Object.freeze([...rows]) }),
        ...(rolled_back === undefined ? {} : { rolled_back }),
    });
};

const readParam = (value: unknown): Read<{ readonly type: SqlType }> => {
    if (!isFields(value)) return undefined;
    const type = readType(value.type);
    return type === undefined ? undefined : Object.freeze({ type });
};

const readTransaction = (value: unknown): Read<SqlResult["transaction"]> => {
    if (!isFields(value)) return undefined;
    const { status, committed } = value;
    if (status !== "idle" && status !== "active" && status !== "failed") return undefined;
    if (committed !== undefined && !isBoolean(committed)) return undefined;
    return Object.freeze({ status, ...(committed === undefined ? {} : { committed }) });
};

const readResult = (answer: unknown): Read<SqlResult> => {
    if (!isFields(answer)) return undefined;
    const statements = listOf(answer.statements, readEntry);
    const transaction = readTransaction(answer.transaction);
    const params = answer.params === undefined ? undefined : listOf(answer.params, readParam);
    if (statements === undefined || transaction === undefined) return undefined;
    if (answer.params !== undefined && params === undefined) return undefined;
    return Object.freeze({
        statements,
        transaction,
        ...(params === undefined ? {} : { params }),
    });
};

/**
 * Reads the answer of a `pgsql` or `mysql` call. Every field with a type is checked, and the
 * result is built from what was checked: an answer that does not read is a frame the client
 * cannot read. A row is not decoded: it is `unknown` (decision 10).
 */
export const readSqlResult = (answer: unknown): Effect.Effect<SqlResult, SurrealProtocolError> => {
    const result = readResult(answer);
    return result === undefined
        ? Effect.fail(new SurrealProtocolError({ reason: "unexpected-answer", cause: answer }))
        : Effect.succeed(result);
};

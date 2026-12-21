/**
 * Type tests of the rows of `v3/PARITY.md` for what a call sends and what it answers: the SQL
 * dialects, the statement answers, the streamed chunks and the request of a transport. Each 2.2.2
 * name's 3.0 form is imported from `surrealdb` and used. Nothing runs.
 */

import type {
    ConnectionStatus,
    QueryChunk,
    QueryStats,
    ServerFailure,
    Session,
    SqlBatchEntry,
    SqlColumn,
    SqlCommand,
    SqlDialect,
    SqlError,
    SqlOptions,
    SqlResult,
    SqlStatementErr,
    SqlStatementOk,
    SqlStatementResult,
    SqlStatements,
    SqlType,
    StatementAnswer,
    Transport,
} from "@surrealdb/effect";
import type { Types } from "effect";
import type * as Effect from "effect/Effect";

declare const db: Session;
declare const failure: ServerFailure;

// ---- The SQL dialects

export const sqlDialect: Types.Equals<SqlDialect, "pgsql" | "mysql"> = true;
export const dialectsAreMethods: Types.Equals<Session["mysql"], Session["pgsql"]> = true;

export const sqlBatchEntry: SqlBatchEntry = { text: "SELECT $1", vars: { _1: 1 } };
export const batchEntryReadOnly = (entry: SqlBatchEntry): void => {
    // @ts-expect-error an entry of a batch is read-only
    entry.text = "SELECT 2";
};
export const sqlStatements: ReadonlyArray<SqlStatements> = [
    "SELECT 1",
    ["SELECT 1", sqlBatchEntry],
];
export const statementsReadOnly = (statements: Extract<SqlStatements, ReadonlyArray<unknown>>) =>
    // @ts-expect-error a batch is a read-only list
    statements.push("SELECT 3");

export const sqlOptions: SqlOptions = {
    variables: { _1: 1 },
    describe: true,
    rowMode: "array",
    valueMode: "text",
    atomic: true,
    isolation: "serializable",
    readOnly: true,
};
export const pgsqlCall: unknown = db.pgsql("SELECT $1", sqlOptions);
// @ts-expect-error a row mode is one of two
export const badRowMode: SqlOptions = { rowMode: "tuple" };

export const sqlType: SqlType = { name: "int4", oid: 23 };
export const sqlColumn: SqlColumn = {
    name: "a",
    type: sqlType,
    nullable: null,
    table: null,
    column: null,
};
export const sqlCommand: SqlCommand = {
    tag: "SELECT 1",
    rows_affected: 1,
    last_insert_id: null,
    warnings: 0,
};
export const sqlError: SqlError = { message: "no", severity: "ERROR", sqlstate: "42P01", errno: 1 };
export const sqlStatementOk: SqlStatementOk = { status: "OK", columns: [sqlColumn], rows: [1] };
/** Rows are not decoded: each is `unknown`. */
export const rowsUnknown: Types.Equals<
    NonNullable<SqlStatementOk["rows"]>,
    ReadonlyArray<unknown>
> = true;
export const sqlStatementErr: SqlStatementErr = { status: "ERR", error: sqlError };
export const sqlStatementResult: ReadonlyArray<SqlStatementResult> = [
    sqlStatementOk,
    sqlStatementErr,
];
export const sqlResult: SqlResult = {
    statements: sqlStatementResult,
    transaction: { status: "idle" },
};
/** What `pgsql` and `mysql` succeed with. */
export const sqlResultIsTheAnswer: Types.Equals<
    Effect.Success<ReturnType<Session["pgsql"]>>,
    SqlResult
> = true;

// ---- The answer of each statement

export const statementAnswer: ReadonlyArray<StatementAnswer> = [
    { ok: true, value: 1 },
    { ok: false, error: failure },
];
export const answerOk: Types.Equals<
    Extract<StatementAnswer, { readonly ok: true }>,
    { readonly ok: true; readonly value: unknown; readonly stats?: QueryStats }
> = true;
export const answerErr: Types.Equals<
    Extract<StatementAnswer, { readonly ok: false }>,
    { readonly ok: false; readonly error: ServerFailure; readonly stats?: QueryStats }
> = true;
// @ts-expect-error a failed statement carries one of the server's ten tags, not any error
export const answerAnyError: StatementAnswer = { ok: false, error: new Error("no") };

// ---- The chunks of a streamed query

export const queryChunkKinds: Types.Equals<
    QueryChunk["kind"],
    "rows" | "single" | "finished" | "failed"
> = true;
export const everyChunkNamesItsStatement: Types.Equals<QueryChunk["statement"], number> = true;
export const valueChunks: ReadonlyArray<Extract<QueryChunk, { readonly kind: "rows" | "single" }>> =
    [
        { kind: "rows", statement: 0, batch: 0, rows: [1, 2] },
        { kind: "single", statement: 1, batch: 0, value: 3 },
    ];
export const failedChunk: Types.Equals<
    Extract<QueryChunk, { readonly kind: "failed" }>["error"],
    ServerFailure
> = true;
export const finishedChunk: Extract<QueryChunk, { readonly kind: "finished" }> = {
    kind: "finished",
    statement: 0,
    batch: 0,
};

// ---- The request of a transport

export const rpcRequest: Transport.Call = { method: "query", params: ["RETURN 1"] };
export const callFields: Types.Equals<
    Extract<keyof Transport.Call, "method" | "params" | "session" | "transaction">,
    "method" | "params" | "session" | "transaction"
> = true;
// @ts-expect-error a call's method is one of the RPC's, not free text
export const freeMethod: Transport.Call = { method: "anything", params: [] };

// ---- The connection's status

export const connectionStatus: Types.Equals<
    ConnectionStatus,
    "connecting" | "connected" | "reconnecting" | "closed"
> = true;

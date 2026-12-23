/**
 * What a `pgsql` or `mysql` call sends and how its answer is read: `sqlParams` and
 * `readSqlResult`. The rows of `SqlOptions`, `SqlResult` and the types of an answer in
 * `v3/PARITY.md` lean on these cases.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { readSqlResult, type SqlResult, sqlParams } from "../../../../sdk/src/Sql.ts";

const read = (answer: unknown) => Effect.runSyncExit(readSqlResult(answer));

const answer: SqlResult = {
    statements: [
        {
            status: "OK",
            time: "1ms",
            command: { tag: "SELECT 1", rows_affected: 1, last_insert_id: null, warnings: 0 },
            columns: [
                {
                    name: "a",
                    type: { name: "int4", oid: 23 },
                    nullable: null,
                    table: null,
                    column: null,
                },
            ],
            rows: [{ a: 1 }],
        },
        {
            status: "ERR",
            error: { message: "no", severity: "ERROR", sqlstate: "42P01", errno: null },
        },
    ],
    transaction: { status: "idle" },
};

describe("sqlParams", () => {
    test("the call's variables are sent beside the text, and the other options after them", () => {
        expect(sqlParams("SELECT $1", undefined)).toEqual(["SELECT $1"]);
        expect(sqlParams("SELECT $1", { variables: { _1: 1 } })).toEqual(["SELECT $1", { _1: 1 }]);
        expect(sqlParams("SELECT 1", { readOnly: true })).toEqual([
            "SELECT 1",
            null,
            { readOnly: true },
        ]);
        expect(
            sqlParams(["SELECT $1", { text: "SELECT 2", vars: { a: 1 } }], {
                variables: { _1: 1 },
                rowMode: "array",
            }),
        ).toEqual([
            ["SELECT $1", { text: "SELECT 2", vars: { a: 1 } }],
            { _1: 1 },
            { rowMode: "array" },
        ]);
    });
});

describe("readSqlResult", () => {
    test("an answer with its statements and its transaction is read, each statement OK or ERR", () => {
        const exit = read(answer);
        expect(Exit.isSuccess(exit) && exit.value).toEqual(answer);
        if (!Exit.isSuccess(exit)) return;
        expect(exit.value.statements.map((each) => each.status)).toEqual(["OK", "ERR"]);
        expect(Object.isFrozen(exit.value.statements)).toBe(true);
    });

    test("an answer without its statements is SurrealProtocolError, unexpected-answer", () => {
        const exit = read({ transaction: { status: "idle" } });
        expect(Exit.isFailure(exit) && exit.cause.reasons[0]).toMatchObject({
            error: { _tag: "SurrealProtocolError", reason: "unexpected-answer" },
        });
    });

    test("a field of the wrong type anywhere fails the whole answer", () => {
        for (const broken of [
            { ...answer, transaction: { status: "open" } },
            { ...answer, statements: [{ status: "OK", columns: [{ name: 1 }] }] },
            { ...answer, statements: [{ status: "ERR", error: { message: "no" } }] },
            { ...answer, statements: [{ status: "MAYBE" }] },
            {
                ...answer,
                statements: [
                    {
                        status: "OK",
                        columns: null,
                        command: { tag: 1, rows_affected: null, last_insert_id: null, warnings: 0 },
                    },
                ],
            },
            {
                ...answer,
                statements: [
                    {
                        status: "OK",
                        columns: [
                            {
                                name: "a",
                                type: { name: 1 },
                                nullable: null,
                                table: null,
                                column: null,
                            },
                        ],
                    },
                ],
            },
            {
                ...answer,
                statements: [
                    {
                        status: "ERR",
                        error: { message: "no", severity: "ERROR", sqlstate: "1", errno: "x" },
                    },
                ],
            },
            { ...answer, statements: [{ status: "OK", columns: null, rows: "many" }] },
        ]) {
            expect(Exit.isFailure(read(broken))).toBe(true);
        }
    });
});

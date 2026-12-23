/**
 * The options of `pgsql` and `mysql` (2.2.2's `SqlOptions`), as the session sends them: each
 * option the caller gives reaches the server's parameters, and a `describe` call's answer has
 * its parameters read. `Session.ts` sends `sqlParams(statements, options)` and reads the answer
 * with `readSqlResult`; the session's own wire test is in `unit/client/sessions.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { readSqlResult, sqlParams } from "../../../../sdk/src/Sql.ts";

describe("the options of pgsql and mysql", () => {
    test("each option is sent beside the statements, the variables null when there are none", () => {
        expect(sqlParams("SELECT 1", { describe: true })).toEqual([
            "SELECT 1",
            null,
            { describe: true },
        ]);
        expect(sqlParams("SELECT 1", { rowMode: "array" })).toEqual([
            "SELECT 1",
            null,
            { rowMode: "array" },
        ]);
        expect(sqlParams("SELECT 1", { valueMode: "text" })).toEqual([
            "SELECT 1",
            null,
            { valueMode: "text" },
        ]);
        expect(
            sqlParams("SELECT $1", {
                variables: { _1: 1 },
                atomic: true,
                isolation: "serializable",
                readOnly: true,
            }),
        ).toEqual([
            "SELECT $1",
            { _1: 1 },
            { atomic: true, isolation: "serializable", readOnly: true },
        ]);
        expect(sqlParams("SELECT 1", { atomic: true, isolation: "snapshot" })).toEqual([
            "SELECT 1",
            null,
            { atomic: true, isolation: "snapshot" },
        ]);
    });

    test("with no option, only the statements and the variables given are sent", () => {
        expect(sqlParams("SELECT 1", undefined)).toEqual(["SELECT 1"]);
        expect(sqlParams("SELECT 1", {})).toEqual(["SELECT 1"]);
        expect(sqlParams("SELECT $1", { variables: { _1: 1 } })).toEqual(["SELECT $1", { _1: 1 }]);
    });

    test("a describe call's answer has the type of each parameter read", async () => {
        const answer = {
            statements: [{ status: "OK", columns: [] }],
            transaction: { status: "idle" },
            params: [{ type: { name: "int4", oid: 23 } }],
        };
        const result = await Effect.runPromise(readSqlResult(answer));
        expect(result.params).toEqual([{ type: { name: "int4", oid: 23 } }]);
        const malformed = { ...answer, params: [{ type: { oid: 23 } }] };
        const exit = await Effect.runPromiseExit(readSqlResult(malformed));
        expect(exit._tag).toBe("Failure");
    });
});

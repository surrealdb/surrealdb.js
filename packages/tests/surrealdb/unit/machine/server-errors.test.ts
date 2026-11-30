/**
 * The 2.x tests of reading the server's errors (`packages/tests/surrealdb/unit/errors/
 * server-error.test.ts`, its `parseRpcError`, `parseQueryError`, unknown kinds and cause chain
 * sections), ported onto the connection's reader (`server-errors.ts`). Each test keeps its 2.x
 * name.
 *
 * 2.x read an error into one of its classes, with getters for each detail. The connection reads
 * it into a report whose `kind` narrows `details` to that kind's own (`typecheck/machine` and the
 * report's type), and the client builds its tagged errors from the report. So where 2.x asked a
 * getter (`isTokenExpired`, `tableName`), the port asks the detail it reads. Two things differ by
 * design: a kind this version does not know is `Internal`, with `sentKind` keeping what was sent,
 * so no information is lost; and a timeout's duration is kept as it was sent, a `Duration` or the
 * plain `{ secs, nanos }`, for the client to read. The 2.x tests of the classes themselves
 * (`ErrorKind`, `ServerError`, `ResponseError`) are the client's.
 */
import { describe, expect, test } from "bun:test";
import { readQueryError, readRpcError } from "@surrealdb/connection";
import * as Sqon from "@surrealdb/sqon";

const read = (raw: unknown) => readRpcError(Sqon, raw);

/** The report of `raw`, which must be one. */
const report = (raw: unknown) => {
    const made = read(raw);
    if (made === undefined) throw new Error("not an error the server sends");
    return made;
};

describe("parseRpcError (new format)", () => {
    const cases: ReadonlyArray<{
        readonly name: string;
        readonly raw: Readonly<Record<string, unknown>>;
    }> = [
        {
            name: "NotAllowed with TokenExpired details",
            raw: {
                code: -32002,
                kind: "NotAllowed",
                message: "Token has expired",
                details: { kind: "Auth", details: { kind: "TokenExpired" } },
            },
        },
        {
            name: "NotAllowed with InvalidAuth details",
            raw: {
                code: -32002,
                kind: "NotAllowed",
                message: "Invalid credentials",
                details: { kind: "Auth", details: { kind: "InvalidAuth" } },
            },
        },
        {
            name: "NotAllowed with Method details",
            raw: {
                code: -32602,
                kind: "NotAllowed",
                message: "Method not allowed",
                details: { kind: "Method", details: { name: "begin" } },
            },
        },
        {
            name: "NotAllowed with Scripting details",
            raw: {
                code: -32602,
                kind: "NotAllowed",
                message: "Scripting is blocked",
                details: { kind: "Scripting" },
            },
        },
        {
            name: "NotAllowed with Function details",
            raw: {
                code: -32602,
                kind: "NotAllowed",
                message: "Function not allowed",
                details: { kind: "Function", details: { name: "fn::custom" } },
            },
        },
        {
            name: "NotFound with Table details",
            raw: {
                code: -32000,
                kind: "NotFound",
                message: "Table not found",
                details: { kind: "Table", details: { name: "users" } },
            },
        },
        {
            name: "NotFound with Record details",
            raw: {
                code: -32000,
                kind: "NotFound",
                message: "Record not found",
                details: { kind: "Record", details: { id: "users:123" } },
            },
        },
        {
            name: "NotFound with Method details",
            raw: {
                code: -32601,
                kind: "NotFound",
                message: "Method not found",
                details: { kind: "Method", details: { name: "unknown_method" } },
            },
        },
        {
            name: "NotFound with Namespace details",
            raw: {
                code: -32000,
                kind: "NotFound",
                message: "Namespace not found",
                details: { kind: "Namespace", details: { name: "test" } },
            },
        },
        {
            name: "NotFound with Database details",
            raw: {
                code: -32000,
                kind: "NotFound",
                message: "Database not found",
                details: { kind: "Database", details: { name: "test" } },
            },
        },
        {
            name: "AlreadyExists with Record details",
            raw: {
                code: -32000,
                kind: "AlreadyExists",
                message: "Record already exists",
                details: { kind: "Record", details: { id: "users:123" } },
            },
        },
        {
            name: "AlreadyExists with Table details",
            raw: {
                code: -32000,
                kind: "AlreadyExists",
                message: "Table already exists",
                details: { kind: "Table", details: { name: "users" } },
            },
        },
        {
            name: "Validation with Parse details",
            raw: {
                code: -32700,
                kind: "Validation",
                message: "Parse error",
                details: { kind: "Parse" },
            },
        },
        {
            name: "Validation with InvalidParameter details",
            raw: {
                code: -32603,
                kind: "Validation",
                message: "Invalid parameter",
                details: { kind: "InvalidParameter", details: { name: "limit" } },
            },
        },
        {
            name: "Query with NotExecuted details",
            raw: {
                code: -32003,
                kind: "Query",
                message: "Query not executed",
                details: { kind: "NotExecuted" },
            },
        },
        {
            name: "Query with TimedOut details",
            raw: {
                code: -32004,
                kind: "Query",
                message: "Query timed out",
                details: { kind: "TimedOut", details: { duration: { secs: 5, nanos: 0 } } },
            },
        },
        {
            name: "Query with TimedOut details (sub-second plain object)",
            raw: {
                code: -32004,
                kind: "Query",
                message: "Query timed out",
                details: {
                    kind: "TimedOut",
                    details: { duration: { secs: 1, nanos: 500_000_000 } },
                },
            },
        },
        {
            name: "Query with Cancelled details",
            raw: {
                code: -32005,
                kind: "Query",
                message: "Query cancelled",
                details: { kind: "Cancelled" },
            },
        },
        {
            name: "Configuration error",
            raw: {
                code: -32604,
                kind: "Configuration",
                message: "Live queries not supported",
                details: { kind: "LiveQueryNotSupported" },
            },
        },
        {
            name: "Serialization error",
            raw: {
                code: -32008,
                kind: "Serialization",
                message: "Deserialization failed",
                details: { kind: "Deserialization" },
            },
        },
    ];
    for (const { name, raw } of cases)
        test(name, () => {
            // The kind, the code, the message and a detail of that kind are read as sent.
            expect<unknown>(report(raw)).toEqual({
                source: "server",
                kind: raw.kind,
                sentKind: raw.kind,
                code: raw.code,
                message: raw.message,
                details: raw.details,
                cause: undefined,
            });
        });

    test("Query with TimedOut details (Duration as decoded from the binary protocols)", () => {
        const duration = Sqon.Duration.milliseconds(200);
        const made = report({
            code: -32004,
            kind: "Query",
            message: "Query timed out",
            details: { kind: "TimedOut", details: { duration } },
        });
        if (made.kind !== "Query" || made.details?.kind !== "TimedOut")
            throw new Error("not a timeout");
        expect(made.details.details.duration).toBe(duration);
    });

    test("Query with TimedOut kind but no details has no timeout", () => {
        // A timeout's detail must carry its duration, so one without is no detail of the kind.
        expect(
            report({
                code: -32004,
                kind: "Query",
                message: "Query timed out",
                details: { kind: "TimedOut" },
            }).details,
        ).toBeUndefined();
    });

    test("Thrown error", () => {
        expect(
            report({ code: -32006, kind: "Thrown", message: "Custom user error" }),
        ).toMatchObject({ kind: "Thrown", message: "Custom user error", details: undefined });
    });

    test("Internal error", () => {
        expect(
            report({ code: -32000, kind: "Internal", message: "Something went wrong" }),
        ).toMatchObject({ kind: "Internal", sentKind: "Internal" });
    });

    test("error with no details", () => {
        expect(report({ code: -32000, kind: "NotFound", message: "Not found" })).toMatchObject({
            kind: "NotFound",
            details: undefined,
        });
    });

    test("error with null details", () => {
        expect(
            report({ code: -32000, kind: "Internal", message: "Error", details: null }).details,
        ).toBeUndefined();
    });

    test("a detail that is not one of its kind's is not read as one", () => {
        expect(
            report({
                code: -32000,
                kind: "NotFound",
                message: "m",
                details: { kind: "Parse" },
            }).details,
        ).toBeUndefined();
    });
});

describe("parseRpcError (old format, kind derived from code)", () => {
    for (const [code, kind] of [
        [-32700, "Validation"],
        [-32600, "Validation"],
        [-32601, "NotFound"],
        [-32602, "NotAllowed"],
        [-32603, "Validation"],
        [-32604, "Configuration"],
        [-32605, "Configuration"],
        [-32606, "Configuration"],
        [-32000, "Internal"],
        [-32001, "Connection"],
        [-32002, "NotAllowed"],
        [-32003, "Query"],
        [-32004, "Query"],
        [-32005, "Query"],
        [-32006, "Thrown"],
        [-32007, "Serialization"],
        [-32008, "Serialization"],
    ] as const)
        test(`code ${code} -> ${kind}`, () => {
            expect(report({ code, message: "m" })).toMatchObject({ kind, sentKind: kind, code });
        });

    test("unknown code -> Internal", () => {
        expect(report({ code: -99999, message: "Unknown" })).toMatchObject({
            kind: "Internal",
            code: -99999,
        });
    });

    test("old format preserves code and message", () => {
        expect(report({ code: -32002, message: "Invalid credentials" })).toMatchObject({
            code: -32002,
            message: "Invalid credentials",
            details: undefined,
        });
    });

    test("what is not an error the server sends is not read as one", () => {
        for (const raw of [
            null,
            "text",
            1,
            { message: "no code" },
            { code: 1 },
            { code: "1", message: "m" },
        ])
            expect(read(raw)).toBeUndefined();
    });
});

describe("parseQueryError", () => {
    test("new format with kind + details", () => {
        expect(
            readQueryError(Sqon, {
                status: "ERR",
                time: "1ms",
                result: "Table not found",
                kind: "NotFound",
                details: { kind: "Table", details: { name: "users" } },
            }),
        ).toEqual({
            source: "server",
            kind: "NotFound",
            sentKind: "NotFound",
            code: 0,
            message: "Table not found",
            details: { kind: "Table", details: { name: "users" } },
            cause: undefined,
        });
    });

    test("old format (message only, no kind)", () => {
        expect(
            readQueryError(Sqon, {
                status: "ERR",
                time: "1ms",
                result: "There was a problem with the database: Table not found",
            }),
        ).toMatchObject({
            kind: "Internal",
            code: 0,
            message: "There was a problem with the database: Table not found",
            details: undefined,
        });
    });

    test("unwraps double-wrapped details from query result path", () => {
        expect(
            readQueryError(Sqon, {
                status: "ERR",
                time: "1ms",
                result: "Record already exists",
                kind: "AlreadyExists",
                details: {
                    kind: "AlreadyExists",
                    details: { kind: "Record", details: { id: "person:dup" } },
                },
            })?.details,
        ).toEqual({ kind: "Record", details: { id: "person:dup" } });
    });
});

describe("unknown error kinds", () => {
    test("unknown kind creates base ServerError", () => {
        expect(
            report({
                code: -32000,
                kind: "FutureErrorKind",
                message: "Some new error",
                details: { kind: "SomeNewDetail", details: { foo: "bar" } },
            }),
        ).toMatchObject({
            kind: "Internal",
            sentKind: "FutureErrorKind",
            message: "Some new error",
            details: { kind: "SomeNewDetail", details: { foo: "bar" } },
        });
    });

    test("unknown kind does not lose information", () => {
        expect(
            report({ code: -32000, kind: "BrandNew", message: "Details preserved" }).sentKind,
        ).toBe("BrandNew");
    });
});

describe("cause chain", () => {
    test("RPC error with single cause", () => {
        const made = report({
            code: -32000,
            kind: "Internal",
            message: "Outer error",
            cause: {
                kind: "NotFound",
                message: "Inner: table missing",
                details: { kind: "Table", details: { name: "users" } },
            },
        });
        expect(made.message).toBe("Outer error");
        // A cause carries no code on the wire.
        expect(made.cause).toEqual({
            source: "server",
            kind: "NotFound",
            sentKind: "NotFound",
            code: 0,
            message: "Inner: table missing",
            details: { kind: "Table", details: { name: "users" } },
            cause: undefined,
        });
    });

    test("RPC error with deeply nested cause chain", () => {
        const made = report({
            code: -32002,
            kind: "NotAllowed",
            message: "Permission denied",
            cause: {
                kind: "Validation",
                message: "Bad input",
                cause: { kind: "Internal", message: "Root cause" },
            },
        });
        expect(made.kind).toBe("NotAllowed");
        expect(made.cause).toMatchObject({ kind: "Validation", message: "Bad input" });
        expect(made.cause?.cause).toMatchObject({
            kind: "Internal",
            message: "Root cause",
            cause: undefined,
        });
    });

    test("query error with cause", () => {
        const made = readQueryError(Sqon, {
            status: "ERR",
            time: "1ms",
            result: "Query failed",
            kind: "Query",
            details: { kind: "Cancelled" },
            cause: { kind: "Internal", message: "Backend unavailable" },
        });
        expect(made).toMatchObject({ kind: "Query", details: { kind: "Cancelled" } });
        expect(made?.cause).toMatchObject({ kind: "Internal", message: "Backend unavailable" });
    });

    test("cause with null or missing cause terminates chain", () => {
        const made = report({
            code: -32000,
            kind: "Internal",
            message: "Outer",
            cause: { kind: "Internal", message: "Inner", cause: null },
        });
        expect(made.cause).toBeDefined();
        expect(made.cause?.cause).toBeUndefined();
    });

    test("null cause on top-level produces no cause", () => {
        expect(
            report({ code: -32000, kind: "Internal", message: "No cause", cause: null }).cause,
        ).toBeUndefined();
    });

    test("missing cause field produces no cause", () => {
        expect(
            report({ code: -32000, kind: "Internal", message: "No cause" }).cause,
        ).toBeUndefined();
    });

    test("cause inherits correct subclass based on kind", () => {
        expect(
            report({
                code: -32000,
                kind: "Internal",
                message: "Wrapper",
                cause: {
                    kind: "AlreadyExists",
                    message: "Duplicate record",
                    details: { kind: "Record", details: { id: "person:1" } },
                },
            }).cause,
        ).toMatchObject({
            kind: "AlreadyExists",
            details: { kind: "Record", details: { id: "person:1" } },
        });
    });

    test("cause with unknown kind creates base ServerError", () => {
        expect(
            report({
                code: -32000,
                kind: "Internal",
                message: "Wrapper",
                cause: {
                    kind: "FutureKind",
                    message: "From a newer server",
                    details: { kind: "NewDetail" },
                },
            }).cause,
        ).toMatchObject({
            kind: "Internal",
            sentKind: "FutureKind",
            details: { kind: "NewDetail" },
        });
    });
});

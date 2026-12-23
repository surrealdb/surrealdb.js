/**
 * `ServerFields.code` (2.2.2's `ServerErrorOptions.code`): the server's numeric code is kept on
 * the tagged error the transport reads, whichever kind it is, and for the legacy form too. And
 * each detail that one of 2.2.2's getters read (`isParseError`, `parameterName`,
 * `isLiveQueryNotSupported`, `isNotExecuted`, `isCancelled`, `isTransactionConflict`,
 * `isDeserialization`, `isTokenExpired`, `isInvalidAuth`, `isScriptingBlocked`, `methodName`,
 * `functionName`, `tableName`, `recordId`, `namespaceName`, `databaseName`), and each detail of
 * `AlreadyExists` and `Connection`, is read by the SDK's own reader into the class of its kind,
 * with its fields.
 */
import { describe, expect, test } from "bun:test";
import { readServerError } from "../../../../sdk/src/internal/server-error.ts";

describe("the server's code", () => {
    test("is kept on the tagged error, with the kind and without one", () => {
        expect(readServerError({ code: -32000, kind: "Validation", message: "m" })).toMatchObject({
            _tag: "SurrealValidationError",
            code: -32000,
        });
        expect(readServerError({ code: 403, kind: "NotAllowed", message: "m" })).toMatchObject({
            _tag: "SurrealNotAllowedError",
            code: 403,
        });
        expect(readServerError({ code: -32602, message: "m" })).toMatchObject({ code: -32602 });
    });
});

/** What the reader makes of a server error of this kind with this detail. */
const read = (kind: string, details: unknown) => {
    const error = readServerError({ code: -32000, kind, message: "m", details });
    return { tag: error._tag, details: "details" in error ? error.details : undefined };
};

describe("the details 2.2.2's getters read", () => {
    test("each is kept on the class of its kind, with its fields", () => {
        const cases: ReadonlyArray<readonly [string, unknown, string]> = [
            ["Validation", { kind: "Parse" }, "SurrealValidationError"],
            [
                "Validation",
                { kind: "InvalidParameter", details: { name: "id" } },
                "SurrealValidationError",
            ],
            ["Configuration", { kind: "LiveQueryNotSupported" }, "SurrealConfigurationError"],
            ["Query", { kind: "NotExecuted" }, "SurrealQueryError"],
            ["Query", { kind: "Cancelled" }, "SurrealQueryError"],
            ["Query", { kind: "TransactionConflict" }, "SurrealQueryError"],
            ["Serialization", { kind: "Deserialization" }, "SurrealSerializationError"],
            [
                "NotAllowed",
                { kind: "Auth", details: { kind: "TokenExpired" } },
                "SurrealNotAllowedError",
            ],
            [
                "NotAllowed",
                { kind: "Auth", details: { kind: "InvalidAuth" } },
                "SurrealNotAllowedError",
            ],
            ["NotAllowed", { kind: "Scripting" }, "SurrealNotAllowedError"],
            ["NotAllowed", { kind: "Method", details: { name: "kill" } }, "SurrealNotAllowedError"],
            [
                "NotAllowed",
                { kind: "Function", details: { name: "fn::f" } },
                "SurrealNotAllowedError",
            ],
            ["NotFound", { kind: "Table", details: { name: "person" } }, "SurrealNotFoundError"],
            ["NotFound", { kind: "Record", details: { id: "person:ada" } }, "SurrealNotFoundError"],
            ["NotFound", { kind: "Method", details: { name: "kill" } }, "SurrealNotFoundError"],
            ["NotFound", { kind: "Namespace", details: { name: "app" } }, "SurrealNotFoundError"],
            ["NotFound", { kind: "Database", details: { name: "main" } }, "SurrealNotFoundError"],
            [
                "AlreadyExists",
                { kind: "Session", details: { id: "s-1" } },
                "SurrealAlreadyExistsError",
            ],
            [
                "AlreadyExists",
                { kind: "Record", details: { id: "person:ada" } },
                "SurrealAlreadyExistsError",
            ],
            [
                "AlreadyExists",
                { kind: "Table", details: { name: "person" } },
                "SurrealAlreadyExistsError",
            ],
            [
                "AlreadyExists",
                { kind: "Namespace", details: { name: "app" } },
                "SurrealAlreadyExistsError",
            ],
            [
                "AlreadyExists",
                { kind: "Database", details: { name: "main" } },
                "SurrealAlreadyExistsError",
            ],
            ["Connection", { kind: "Uninitialised" }, "SurrealServerConnectionError"],
            ["Connection", { kind: "AlreadyConnected" }, "SurrealServerConnectionError"],
        ];
        for (const [kind, details, tag] of cases) {
            const got: unknown = read(kind, details);
            expect(got).toEqual({ tag, details });
        }
    });
});

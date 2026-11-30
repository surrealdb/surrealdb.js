/**
 * `RpcErrorCause`, read into the chain of `ServerErrorCause` on a server error: a cause that
 * names an empty kind is `Internal`, as one that names none, and a cause with no message ends the
 * chain, where 2.2.2 made it a cause whose message was `undefined`.
 */
import { describe, expect, test } from "bun:test";
import { readServerError } from "../../../../sdk/src/internal/server-error.ts";

describe("the cause chain of a server error", () => {
    test("a cause whose kind is empty is Internal", () => {
        const error = readServerError({
            code: -32000,
            message: "Outer",
            cause: { kind: "", message: "In" },
        });
        expect(error.cause?.kind).toBe("Internal");
        expect(error.cause?.message).toBe("In");
    });

    test("a cause with no message ends the chain, and what is under it is not read", () => {
        const error = readServerError({
            code: -32000,
            kind: "Internal",
            message: "Outer",
            cause: { kind: "Internal", message: "Inner", cause: { kind: "Query", details: {} } },
        });
        expect(error.cause?.message).toBe("Inner");
        expect(error.cause?.cause).toBeUndefined();
    });
});

describe("an error with no kind", () => {
    test("is the kind 2.2.2's CODE_TO_KIND gives its legacy code", () => {
        // 2.2.2's table, `internal/parse-error.ts`, as it stood
        const legacy: ReadonlyArray<readonly [number, string]> = [
            [-32700, "SurrealValidationError"],
            [-32600, "SurrealValidationError"],
            [-32601, "SurrealNotFoundError"],
            [-32602, "SurrealNotAllowedError"],
            [-32603, "SurrealValidationError"],
            [-32604, "SurrealConfigurationError"],
            [-32605, "SurrealConfigurationError"],
            [-32606, "SurrealConfigurationError"],
            [-32000, "SurrealServerInternalError"],
            [-32001, "SurrealServerConnectionError"],
            [-32002, "SurrealNotAllowedError"],
            [-32003, "SurrealQueryError"],
            [-32004, "SurrealQueryError"],
            [-32005, "SurrealQueryError"],
            [-32009, "SurrealQueryError"],
            [-32006, "SurrealThrownError"],
            [-32007, "SurrealSerializationError"],
            [-32008, "SurrealSerializationError"],
        ];
        for (const [code, tag] of legacy) {
            const read: string = readServerError({ code, message: "m" })._tag;
            expect([code, read]).toEqual([code, tag]);
        }
    });
});

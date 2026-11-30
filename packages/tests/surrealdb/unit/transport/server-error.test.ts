/**
 * The reader of the server's errors (2.2.2 `internal/parse-error.ts`), with the vectors of each
 * kind. That a known detail is kept and an unknown one dropped is behaviour on input from the
 * wire, which no type can prove.
 */
import { describe, expect, test } from "bun:test";
import { Duration } from "@surrealdb/sqon";
import { readServerError } from "../../../../sdk/src/internal/server-error.ts";

describe("the server's error, read by kind and never by message", () => {
    test("each kind has its own tag", () => {
        const tags = Object.fromEntries(
            [
                "Validation",
                "Configuration",
                "Thrown",
                "Query",
                "Serialization",
                "NotAllowed",
                "NotFound",
                "AlreadyExists",
                "Connection",
                "Internal",
            ].map((kind) => [kind, readServerError({ code: 0, kind, message: "m" })._tag]),
        );
        expect(tags).toEqual({
            Validation: "SurrealValidationError",
            Configuration: "SurrealConfigurationError",
            Thrown: "SurrealThrownError",
            Query: "SurrealQueryError",
            Serialization: "SurrealSerializationError",
            NotAllowed: "SurrealNotAllowedError",
            NotFound: "SurrealNotFoundError",
            AlreadyExists: "SurrealAlreadyExistsError",
            Connection: "SurrealServerConnectionError",
            Internal: "SurrealServerInternalError",
        });
    });

    test("without a kind, the legacy code decides (parse-error.ts:51-70)", () => {
        expect(readServerError({ code: -32601, message: "x" })._tag).toBe("SurrealNotFoundError");
        expect(readServerError({ code: -32006, message: "x" })._tag).toBe("SurrealThrownError");
        expect(readServerError({ code: -1, message: "x" })._tag).toBe("SurrealServerInternalError");
    });

    test("the message is kept, never read: a message that names a kind does not choose it", () => {
        const error = readServerError({ code: 0, kind: "Query", message: "NotFound: Validation" });
        expect(error._tag).toBe("SurrealQueryError");
        expect(error.message).toBe("NotFound: Validation");
        // Kept as sent, its spacing and its lines too.
        const spaced = " There was a problem:\n  Validation \n";
        expect(readServerError({ code: 0, kind: "Query", message: spaced }).message).toBe(spaced);
    });

    test("a kind this version does not know is internal, and keeps the kind as sent", () => {
        const error = readServerError({
            code: 0,
            kind: "Quantum",
            message: "m",
            details: { kind: "Spin" },
        });
        expect(error._tag).toBe("SurrealServerInternalError");
        expect(error._tag === "SurrealServerInternalError" && error.kind).toBe("Quantum");
        expect(error.details).toEqual({ kind: "Spin" });
    });

    test("a known detail is kept with its fields, and an unknown or malformed one is dropped", () => {
        const read = (kind: string, details: unknown) =>
            readServerError({ code: 0, kind, message: "", details }).details;
        expect(read("Validation", { kind: "InvalidParameter", details: { name: "x" } })).toEqual({
            kind: "InvalidParameter",
            details: { name: "x" },
        });
        expect(
            read("Validation", { kind: "InvalidParameter", details: { name: 3 } }),
        ).toBeUndefined();
        expect(read("Validation", { kind: "Newer" })).toBeUndefined();
        expect(read("NotAllowed", { kind: "Auth", details: { kind: "TokenExpired" } })).toEqual({
            kind: "Auth",
            details: { kind: "TokenExpired" },
        });
        expect(read("NotFound", { kind: "Session", details: { id: null } })).toEqual({
            kind: "Session",
            details: { id: null },
        });
        expect(
            read("Query", { kind: "TimedOut", details: { duration: { secs: 1, nanos: 0 } } }),
        ).toEqual({
            kind: "TimedOut",
            details: { duration: { secs: 1, nanos: 0 } },
        });
        const duration = new Duration("1s");
        expect(read("Query", { kind: "TimedOut", details: { duration } })).toEqual({
            kind: "TimedOut",
            details: { duration },
        });
    });

    test("a statement's error, with its message in result and its detail wrapped once more", () => {
        const error = readServerError(
            {
                status: "ERR",
                result: "conflict",
                kind: "Query",
                details: { kind: "Query", details: { kind: "TransactionConflict" } },
            },
            { statement: 2 },
        );
        expect(error._tag).toBe("SurrealQueryError");
        expect(error.message).toBe("conflict");
        expect(error.statement).toBe(2);
        expect(error.details).toEqual({ kind: "TransactionConflict" });
    });

    test("something that is not an error object is an internal error with no message", () => {
        const error = readServerError("boom");
        expect(error._tag).toBe("SurrealServerInternalError");
        expect(error.message).toBe("");
    });
});

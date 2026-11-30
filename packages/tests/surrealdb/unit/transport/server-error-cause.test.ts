/**
 * The server error's cause chain, ported from 2.2.2's
 * `packages/tests/surrealdb/unit/errors/server-error.test.ts`, "cause chain"
 * (`sdk/src/internal/parse-error.ts:92-99`). 2.2.2 made each cause a `ServerError` of its kind;
 * 3.0 keeps each as a `ServerErrorCause`, read-only: its kind, `Internal` when none is named, its
 * message, its detail as an open one, and its own cause.
 */
import { describe, expect, test } from "bun:test";
import { MAX_CAUSE_DEPTH, readServerError } from "../../../../sdk/src/internal/server-error.ts";

describe("cause chain", () => {
    test("RPC error with single cause", () => {
        const error = readServerError({
            code: -32000,
            kind: "Internal",
            message: "Outer error",
            cause: {
                kind: "NotFound",
                message: "Inner: table missing",
                details: { kind: "Table", details: { name: "users" } },
            },
        });
        expect(error._tag).toBe("SurrealServerInternalError");
        expect(error.message).toBe("Outer error");
        expect(error.cause).toEqual({
            kind: "NotFound",
            message: "Inner: table missing",
            details: { kind: "Table", details: { name: "users" } },
            cause: undefined,
        });
    });

    test("RPC error with deeply nested cause chain", () => {
        const error = readServerError({
            code: -32002,
            kind: "NotAllowed",
            message: "Permission denied",
            cause: {
                kind: "Validation",
                message: "Bad input",
                cause: { kind: "Internal", message: "Root cause" },
            },
        });
        expect(error._tag).toBe("SurrealNotAllowedError");
        expect(error.cause?.kind).toBe("Validation");
        expect(error.cause?.message).toBe("Bad input");
        expect(error.cause?.cause?.kind).toBe("Internal");
        expect(error.cause?.cause?.message).toBe("Root cause");
        expect(error.cause?.cause?.cause).toBeUndefined();
    });

    test("query error with cause", () => {
        const error = readServerError(
            {
                status: "ERR",
                time: "1ms",
                result: "Query failed",
                kind: "Query",
                details: { kind: "Cancelled" },
                cause: { kind: "Internal", message: "Backend unavailable" },
            },
            { statement: 0 },
        );
        expect(error._tag).toBe("SurrealQueryError");
        expect(error.details).toEqual({ kind: "Cancelled" });
        expect(error.cause?.message).toBe("Backend unavailable");
    });

    test("a cause that names no kind is Internal, as 2.2.2 resolved it", () => {
        const error = readServerError({ code: -32000, message: "Outer", cause: { message: "In" } });
        expect(error.cause?.kind).toBe("Internal");
    });

    test("cause with null or missing cause terminates chain", () => {
        const error = readServerError({
            code: -32000,
            kind: "Internal",
            message: "Outer",
            cause: { kind: "Internal", message: "Inner", cause: null },
        });
        expect(error.cause).toBeDefined();
        expect(error.cause?.cause).toBeUndefined();
    });

    test("null cause on top-level produces no cause", () => {
        const error = readServerError({
            code: -32000,
            kind: "Internal",
            message: "No cause",
            cause: null,
        });
        expect(error.cause).toBeUndefined();
        expect("cause" in error && error.cause !== undefined).toBe(false);
    });

    test("missing cause field produces no cause", () => {
        const error = readServerError({ code: -32000, kind: "Internal", message: "Plain" });
        expect(error.cause).toBeUndefined();
    });

    test("a cause is read-only", () => {
        const error = readServerError({
            code: -32000,
            kind: "Internal",
            message: "Outer",
            cause: { kind: "Internal", message: "Inner" },
        });
        expect(Object.isFrozen(error.cause)).toBe(true);
    });

    test("a chain that comes back to itself ends at the depth limit, and nothing overflows", () => {
        const looped: { kind: string; message: string; cause?: unknown } = {
            kind: "Internal",
            message: "again",
        };
        looped.cause = looped;
        const error = readServerError({ code: -32000, message: "Outer", cause: looped });
        let depth = 0;
        for (let cause = error.cause; cause !== undefined; cause = cause.cause) depth += 1;
        expect(depth).toBe(MAX_CAUSE_DEPTH);
    });
});

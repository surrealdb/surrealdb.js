/**
 * The client's part of 2.2.2's `packages/tests/surrealdb/unit/errors/server-error.test.ts`: its
 * "ErrorKind" and "ServerError" sections, and the "cause chain" cases about the error classes
 * themselves, each by its 2.x name. The reader's cases are ported onto the connection's reader
 * (`unit/machine/server-errors.test.ts`) and the chain's onto the client's
 * (`unit/transport/server-error-cause.test.ts`).
 *
 * 2.2.2 had one `ServerError` class with a `kind`, and a subclass for each kind. 3.0 has a tagged
 * error for each kind (decision 25): `ErrorKind` is the tag, compared as `_tag`; a server error is
 * still an `Error`, with its message in its stack; and its cause is a `ServerErrorCause`, read
 * only, where 2.2.2 made each cause a `ServerError`. A failure is an Effect's error, not thrown:
 * "thrown error preserves cause chain when caught" is a failed Effect whose error is caught by
 * its tag. `ResponseError`, a deprecated alias of `ServerError`, is removed (decision 25; its row
 * says so), so its two cases have no 3.0 form.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import {
    type ServerErrorCause,
    SurrealNotAllowedError,
    SurrealNotFoundError,
    SurrealServerInternalError,
} from "../../../../sdk/src/errors.ts";
import { readServerError } from "../../../../sdk/src/internal/server-error.ts";

const internal = (message: string, cause?: ServerErrorCause) =>
    new SurrealServerInternalError({
        code: 0,
        kind: "Internal",
        message,
        details: undefined,
        statement: undefined,
        ...(cause === undefined ? {} : { cause }),
    });

describe("ErrorKind", () => {
    test("provides string constants for all known kinds", () => {
        const kinds = [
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
        ];
        // Each kind is a tag of its own, and none is read as another.
        const tags = kinds.map((kind) => readServerError({ code: 0, kind, message: "" })._tag);
        expect(new Set(tags).size).toBe(kinds.length);
    });

    test("can be used for comparison", () => {
        const error = readServerError({ code: -32000, kind: "NotFound", message: "Test" });
        expect(error._tag === "SurrealNotFoundError").toBe(true);
        expect(error instanceof SurrealNotFoundError).toBe(true);
    });
});

describe("ServerError", () => {
    test("extends Error and SurrealError", () => {
        const error = internal("test");
        expect(error).toBeInstanceOf(Error);
        expect(error).toBeInstanceOf(SurrealServerInternalError);
    });

    test("name includes kind", () => {
        expect(readServerError({ code: 0, kind: "NotFound", message: "test" })._tag).toBe(
            "SurrealNotFoundError",
        );
    });

    test("subclass name is the class name", () => {
        const error = new SurrealNotFoundError({
            code: 0,
            message: "test",
            details: undefined,
            statement: undefined,
        });
        expect(error._tag).toBe("SurrealNotFoundError");
    });

    test("defaults code to 0 when not provided", () => {
        expect(readServerError({ kind: "Internal", message: "test" }).code).toBe(0);
    });

    test("defaults details to undefined when null", () => {
        expect(
            readServerError({ code: 0, kind: "Internal", message: "test", details: null }).details,
        ).toBeUndefined();
    });

    test("message appears in stack trace", () => {
        expect(internal("test error message").stack).toContain("test error message");
    });
});

describe("cause chain, of the error itself", () => {
    test("cause is the native Error.cause (JS error chaining)", () => {
        const error = readServerError({
            code: -32000,
            kind: "Internal",
            message: "Outer",
            cause: { kind: "NotFound", message: "Inner" },
        });
        const native: unknown = Reflect.get(error, "cause");
        expect(native).toBe(error.cause);
        expect(error.cause?.kind).toBe("NotFound");
    });

    test("ServerError constructed directly with cause", () => {
        const inner: ServerErrorCause = {
            kind: "NotFound",
            message: "table missing",
            details: undefined,
            cause: undefined,
        };
        const outer = internal("wrapped", inner);
        expect(outer.cause).toBe(inner);
        expect(Reflect.get(outer, "cause")).toBe(inner);
    });

    test("ServerError constructed without cause has undefined cause", () => {
        expect(internal("no cause").cause).toBeUndefined();
    });

    test("thrown error preserves cause chain when caught", async () => {
        const failed = readServerError({
            code: -32002,
            kind: "NotAllowed",
            message: "Permission denied",
            cause: {
                kind: "Validation",
                message: "Invalid token format",
                cause: { kind: "Internal", message: "Root cause: decode failed" },
            },
        });
        const caught = await Effect.runPromise(
            Effect.catchTag(Effect.fail(failed), "SurrealNotAllowedError", (error) =>
                Effect.succeed(error),
            ),
        );
        expect(caught).toBeInstanceOf(SurrealNotAllowedError);
        expect(caught.message).toBe("Permission denied");
        expect(caught.cause?.kind).toBe("Validation");
        expect(caught.cause?.message).toBe("Invalid token format");
        expect(caught.cause?.cause?.kind).toBe("Internal");
        expect(caught.cause?.cause?.message).toBe("Root cause: decode failed");
        expect(caught.cause?.cause?.cause).toBeUndefined();
    });
});

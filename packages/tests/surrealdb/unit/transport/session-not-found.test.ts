/**
 * A server's "Session not found" is a typed failure, read by its kind and never by its message
 * (decision 25): `SurrealNotFoundError` whose `details` are of kind `Session`. The error object is
 * the one SurrealDB 4.0.0 sends over HTTP for a call that names a session it does not hold.
 */
import { describe, expect, test } from "bun:test";
import { SurrealNotFoundError } from "../../../../sdk/src/errors.ts";
import { readServerError } from "../../../../sdk/src/internal/server-error.ts";

const id = "00000000-0000-4000-8000-000000000001";

describe("a session the server does not hold", () => {
    test("is SurrealNotFoundError of kind Session, with the id the server names", () => {
        const error = readServerError({
            cause: null,
            code: -32000,
            details: { details: { id }, kind: "Session" },
            kind: "NotFound",
            message: `Session not found: ${id}`,
        });
        expect(error).toBeInstanceOf(SurrealNotFoundError);
        expect(error).toMatchObject({ details: { kind: "Session", details: { id } } });
    });

    test("is read by its kind: another message says the same", () => {
        const error = readServerError({
            code: -32000,
            details: { details: { id }, kind: "Session" },
            kind: "NotFound",
            message: "anything",
        });
        expect(error).toMatchObject({
            _tag: "SurrealNotFoundError",
            details: { kind: "Session", details: { id } },
        });
    });
});

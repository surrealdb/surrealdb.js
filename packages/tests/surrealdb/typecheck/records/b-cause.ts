/**
 * A server error's cause is read-only data (rows `RpcErrorCause` and `ServerErrorOptions.cause`
 * of `v3/PARITY.md`): none of a `ServerErrorCause`'s four fields can be written. Nothing here runs.
 */
import type { OpenDetail, ServerErrorCause } from "@surrealdb/effect";

declare const detail: OpenDetail;

export const eachFieldReadOnly = (cause: ServerErrorCause, deeper: ServerErrorCause) => {
    // @ts-expect-error the kind of a cause the server gave cannot be written
    cause.kind = "Internal";
    // @ts-expect-error the message of a cause the server gave cannot be written
    cause.message = "changed";
    // @ts-expect-error the detail of a cause the server gave cannot be written
    cause.details = detail;
    // @ts-expect-error the cause of a cause the server gave cannot be written
    cause.cause = deeper;
};

/** The control: each field is read. */
export const read = (cause: ServerErrorCause) =>
    [cause.kind, cause.message, cause.details, cause.cause] as const;

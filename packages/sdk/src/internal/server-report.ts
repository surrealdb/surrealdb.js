/**
 * The server's error from the connection's report: the wire already read the frame into one of
 * the ten kinds and its detail, so nothing is read again. Used by the WebSocket transport, whose
 * frames the connection reads. The reader of a raw error, for HTTP and a query's statements, is
 * `server-error.ts`, which needs nothing of the connection.
 */
import type { CallError, ServerErrorReport } from "@surrealdb/connection";
import {
    type ServerErrorCause,
    type ServerFailure,
    SurrealAlreadyExistsError,
    SurrealConfigurationError,
    SurrealNotAllowedError,
    SurrealNotFoundError,
    SurrealProtocolError,
    SurrealQueryError,
    SurrealSerializationError,
    SurrealServerConnectionError,
    SurrealServerInternalError,
    SurrealThrownError,
    SurrealValidationError,
} from "../errors.ts";
import type { ErrorSource } from "./server-error.ts";

/** The connection has already bounded the chain and decoded each detail. */
const causeOf = (report: ServerErrorReport | undefined): ServerErrorCause | undefined =>
    report === undefined
        ? undefined
        : Object.freeze({
              kind: report.sentKind,
              message: report.message,
              details: report.details,
              cause: causeOf(report.cause),
          });

/**
 * The server's error, as the connection's wire read it into one of the ten kinds with its
 * detail, as a tagged error. Nothing is read again: the report already holds what the frame
 * said. A failed statement of a query names its index.
 */
export const fromReport = (report: ServerErrorReport, source: ErrorSource = {}): ServerFailure => {
    const { code, message } = report;
    const statement = source.statement;
    const cause = causeOf(report.cause);
    const base =
        cause === undefined ? { code, message, statement } : { code, message, statement, cause };
    switch (report.kind) {
        case "Validation":
            return new SurrealValidationError({ ...base, details: report.details });
        case "Configuration":
            return new SurrealConfigurationError({ ...base, details: report.details });
        case "Thrown":
            return new SurrealThrownError({ ...base, details: report.details });
        case "Query":
            return new SurrealQueryError({ ...base, details: report.details });
        case "Serialization":
            return new SurrealSerializationError({ ...base, details: report.details });
        case "NotAllowed":
            return new SurrealNotAllowedError({ ...base, details: report.details });
        case "NotFound":
            return new SurrealNotFoundError({ ...base, details: report.details });
        case "AlreadyExists":
            return new SurrealAlreadyExistsError({ ...base, details: report.details });
        case "Connection":
            return new SurrealServerConnectionError({ ...base, details: report.details });
        case "Internal":
            return new SurrealServerInternalError({
                ...base,
                kind: report.sentKind,
                details: report.details,
            });
    }
};

/** What a call's error read from its frame is: the server's error, or a frame that was not one. */
export const failureOf = (error: CallError): ServerFailure | SurrealProtocolError =>
    error.source === "server"
        ? fromReport(error)
        : new SurrealProtocolError({ reason: error.reason, cause: error.cause });

/**
 * The server's error from the connection's report: the wire already read the frame into one of
 * the ten kinds and its detail, so nothing is read again. Used by the WebSocket transport, whose
 * frames the connection reads. The reader of a raw error, for HTTP and a query's statements, is
 * `server-error.ts`, which needs nothing of the connection.
 */
import type { CallError, ServerErrorReport } from "@surrealdb/connection";
import {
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

/**
 * The server's error, as the connection's wire read it into one of the ten kinds with its
 * detail, as a tagged error. Nothing is read again: the report already holds what the frame
 * said. A failed statement of a query names its index.
 */
export const fromReport = (report: ServerErrorReport, source: ErrorSource = {}): ServerFailure => {
    const { code, message } = report;
    const statement = source.statement;
    switch (report.kind) {
        case "Validation":
            return new SurrealValidationError({
                code,
                message,
                statement,
                details: report.details,
            });
        case "Configuration":
            return new SurrealConfigurationError({
                code,
                message,
                statement,
                details: report.details,
            });
        case "Thrown":
            return new SurrealThrownError({ code, message, statement, details: report.details });
        case "Query":
            return new SurrealQueryError({ code, message, statement, details: report.details });
        case "Serialization":
            return new SurrealSerializationError({
                code,
                message,
                statement,
                details: report.details,
            });
        case "NotAllowed":
            return new SurrealNotAllowedError({
                code,
                message,
                statement,
                details: report.details,
            });
        case "NotFound":
            return new SurrealNotFoundError({ code, message, statement, details: report.details });
        case "AlreadyExists":
            return new SurrealAlreadyExistsError({
                code,
                message,
                statement,
                details: report.details,
            });
        case "Connection":
            return new SurrealServerConnectionError({
                code,
                message,
                statement,
                details: report.details,
            });
        case "Internal":
            return new SurrealServerInternalError({
                code,
                message,
                statement,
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

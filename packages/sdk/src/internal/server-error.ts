/**
 * Reads the server's error out of an RPC answer, as one of the ten tagged errors.
 *
 * Ported from 2.2.2 `packages/sdk/src/internal/parse-error.ts`. The kind is the server's `kind`,
 * or, from a server that sends none, the one its legacy `code` stands for; the message text is
 * never read for meaning. A detail is kept only when it is one of the unions of 2.2.2, with the
 * fields its kind has, and is `undefined` otherwise: a detail this version does not know is not
 * passed on under a type that does not describe it.
 *
 * Shared by the WebSocket and the HTTP transport. No Effect beyond the error classes.
 */
import { Duration } from "@surrealdb/sqon";
import {
    type AlreadyExistsDetail,
    type AuthDetail,
    type ConfigurationDetail,
    type NotAllowedDetail,
    type NotFoundDetail,
    type OpenDetail,
    type QueryDetail,
    type SerializationDetail,
    type ServerConnectionDetail,
    type ServerErrorCause,
    type ServerFailure,
    SurrealAlreadyExistsError,
    SurrealConfigurationError,
    SurrealNotAllowedError,
    SurrealNotFoundError,
    SurrealQueryError,
    SurrealSerializationError,
    SurrealServerConnectionError,
    SurrealServerInternalError,
    SurrealThrownError,
    SurrealValidationError,
    type ValidationDetail,
} from "../errors.ts";

type Fields = Readonly<Record<string, unknown>>;

const isFields = (value: unknown): value is Fields =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const kindOf = (raw: unknown): string | undefined =>
    isFields(raw) && typeof raw.kind === "string" ? raw.kind : undefined;

/** The `details` of a detail, when it has them. */
const innerOf = (raw: unknown): Fields | undefined =>
    isFields(raw) && isFields(raw.details) ? raw.details : undefined;

/** One text field of a detail's `details`. */
const textOf = (raw: unknown, field: string): string | undefined => {
    const value = innerOf(raw)?.[field];
    return typeof value === "string" ? value : undefined;
};

/** A detail whose `details` hold one text field. */
const named = <const Kind extends string, const Field extends string>(
    kind: Kind,
    field: Field,
    raw: unknown,
) => {
    const value = textOf(raw, field);
    if (value === undefined) return undefined;
    // type assertion: a computed key widens to an index signature; the one key is `field`.
    const details = { [field]: value } as { readonly [K in Field]: string };
    return { kind, details } as const;
};

const auth = (raw: unknown): AuthDetail | undefined => {
    const kind = kindOf(raw);
    switch (kind) {
        case "TokenExpired":
        case "SessionExpired":
        case "InvalidAuth":
        case "UnexpectedAuth":
        case "MissingUserOrPass":
        case "NoSigninTarget":
        case "InvalidPass":
        case "TokenMakingFailed":
        case "InvalidSignup":
            return { kind };
        case "InvalidRole":
            return named(kind, "name", raw);
        case "NotAllowed": {
            const actor = textOf(raw, "actor");
            const action = textOf(raw, "action");
            const resource = textOf(raw, "resource");
            if (actor === undefined || action === undefined || resource === undefined)
                return undefined;
            return { kind, details: { actor, action, resource } };
        }
    }
    return undefined;
};

const validation = (raw: unknown): ValidationDetail | undefined => {
    const kind = kindOf(raw);
    switch (kind) {
        case "Parse":
        case "InvalidRequest":
        case "InvalidParams":
        case "NamespaceEmpty":
        case "DatabaseEmpty":
            return { kind };
        case "InvalidParameter":
            return named(kind, "name", raw);
        case "InvalidContent":
        case "InvalidMerge":
            return named(kind, "value", raw);
    }
    return undefined;
};

const configuration = (raw: unknown): ConfigurationDetail | undefined => {
    const kind = kindOf(raw);
    switch (kind) {
        case "LiveQueryNotSupported":
        case "BadLiveQueryConfig":
        case "BadGraphqlConfig":
            return { kind };
    }
    return undefined;
};

const query = (raw: unknown): QueryDetail | undefined => {
    const kind = kindOf(raw);
    switch (kind) {
        case "NotExecuted":
        case "Cancelled":
        case "TransactionConflict":
            return { kind };
        case "TimedOut": {
            const duration = innerOf(raw)?.duration;
            if (duration instanceof Duration) return { kind, details: { duration } };
            if (
                isFields(duration) &&
                typeof duration.secs === "number" &&
                typeof duration.nanos === "number"
            ) {
                return {
                    kind,
                    details: { duration: { secs: duration.secs, nanos: duration.nanos } },
                };
            }
            return undefined;
        }
    }
    return undefined;
};

const serialization = (raw: unknown): SerializationDetail | undefined => {
    const kind = kindOf(raw);
    switch (kind) {
        case "Serialization":
        case "Deserialization":
            return { kind };
    }
    return undefined;
};

const notAllowed = (raw: unknown): NotAllowedDetail | undefined => {
    const kind = kindOf(raw);
    switch (kind) {
        case "Scripting":
            return { kind };
        case "Auth": {
            const details = auth(innerOf(raw));
            return details === undefined ? undefined : { kind, details };
        }
        case "Method":
        case "Function":
        case "Target":
            return named(kind, "name", raw);
    }
    return undefined;
};

const notFound = (raw: unknown): NotFoundDetail | undefined => {
    const kind = kindOf(raw);
    switch (kind) {
        case "Transaction":
            return { kind };
        case "Session": {
            const id = innerOf(raw)?.id;
            if (id !== null && typeof id !== "string") return undefined;
            return { kind, details: { id } };
        }
        case "Record":
            return named(kind, "id", raw);
        case "Method":
        case "Table":
        case "Namespace":
        case "Database":
            return named(kind, "name", raw);
    }
    return undefined;
};

const alreadyExists = (raw: unknown): AlreadyExistsDetail | undefined => {
    const kind = kindOf(raw);
    switch (kind) {
        case "Session":
        case "Record":
            return named(kind, "id", raw);
        case "Table":
        case "Namespace":
        case "Database":
            return named(kind, "name", raw);
    }
    return undefined;
};

const serverConnection = (raw: unknown): ServerConnectionDetail | undefined => {
    const kind = kindOf(raw);
    switch (kind) {
        case "Uninitialised":
        case "AlreadyConnected":
            return { kind };
    }
    return undefined;
};

/** A detail of a kind for which 2.2.2 has no union, kept in the open shape of the wire. */
const open = (raw: unknown): OpenDetail | undefined => {
    const kind = kindOf(raw);
    if (kind === undefined) return undefined;
    const details = innerOf(raw);
    return details === undefined ? { kind } : { kind, details };
};

/**
 * The wire's `cause`, and its cause in turn, as 2.2.2's `parseCause` read it: a cause with no
 * message, or one that is not an object, ends the chain. Its detail is kept as an open one.
 */
const causeOf = (raw: unknown, depth = 0): ServerErrorCause | undefined => {
    // A chain deeper than any server sends, or one that comes back to itself, ends here.
    if (depth >= MAX_CAUSE_DEPTH) return undefined;
    if (!isFields(raw) || typeof raw.message !== "string") return undefined;
    return Object.freeze({
        kind: typeof raw.kind === "string" && raw.kind.length > 0 ? raw.kind : "Internal",
        message: raw.message,
        details: open(raw.details),
        cause: causeOf(raw.cause, depth + 1),
    });
};

/** How many causes are read at most: far more than a server nests, few enough for any stack. */
export const MAX_CAUSE_DEPTH = 32;

/**
 * The legacy JSON-RPC codes, for a server that sends no `kind` (`parse-error.ts:51-70`).
 * `Connection` is the kind the server calls a connection error.
 */
const kindByCode: Readonly<Record<number, string>> = Object.freeze({
    [-32700]: "Validation",
    [-32600]: "Validation",
    [-32601]: "NotFound",
    [-32602]: "NotAllowed",
    [-32603]: "Validation",
    [-32604]: "Configuration",
    [-32605]: "Configuration",
    [-32606]: "Configuration",
    [-32000]: "Internal",
    [-32001]: "Connection",
    [-32002]: "NotAllowed",
    [-32003]: "Query",
    [-32004]: "Query",
    [-32005]: "Query",
    [-32009]: "Query",
    [-32006]: "Thrown",
    [-32007]: "Serialization",
    [-32008]: "Serialization",
});

/** Where the server's error sits, and which statement of a query it belongs to. */
export interface ErrorSource {
    /** The index of the statement that failed, for a query's result. */
    readonly statement?: number;
}

/**
 * The server's error as a tagged error. `raw` is the error of an RPC answer, `{ code, message,
 * kind?, details? }`, or the result of a failed statement, whose message is in `result`. Anything
 * else is read as an internal error whose message is empty: the server said it failed, and not
 * how.
 */
export const readServerError = (raw: unknown, source: ErrorSource = {}): ServerFailure => {
    const fields = isFields(raw) ? raw : {};
    const code = typeof fields.code === "number" ? fields.code : 0;
    const message =
        typeof fields.message === "string"
            ? fields.message
            : typeof fields.result === "string"
              ? fields.result
              : "";
    const sent =
        typeof fields.kind === "string" && fields.kind.length > 0 ? fields.kind : undefined;
    const kind = sent ?? (code === 0 ? undefined : kindByCode[code]) ?? "Internal";
    let details = fields.details;
    // A failed statement may wrap its detail once more, under its own kind
    // (`parse-error.ts:155-167`).
    if (isFields(details) && details.kind === kind && isFields(details.details)) {
        details = details.details;
    }
    const statement = source.statement;
    const cause = causeOf(fields.cause);
    // What every kind keeps: the cause only when the server gave one.
    const base =
        cause === undefined ? { code, message, statement } : { code, message, statement, cause };
    switch (kind) {
        case "Validation":
            return new SurrealValidationError({
                ...base,
                details: validation(details),
            });
        case "Configuration":
            return new SurrealConfigurationError({
                ...base,
                details: configuration(details),
            });
        case "Thrown":
            return new SurrealThrownError({ ...base, details: open(details) });
        case "Query":
            return new SurrealQueryError({ ...base, details: query(details) });
        case "Serialization":
            return new SurrealSerializationError({
                ...base,
                details: serialization(details),
            });
        case "NotAllowed":
            return new SurrealNotAllowedError({
                ...base,
                details: notAllowed(details),
            });
        case "NotFound":
            return new SurrealNotFoundError({
                ...base,
                details: notFound(details),
            });
        case "AlreadyExists":
            return new SurrealAlreadyExistsError({
                ...base,
                details: alreadyExists(details),
            });
        case "Connection":
            return new SurrealServerConnectionError({
                ...base,
                details: serverConnection(details),
            });
    }
    // `Internal`, and every kind this version does not know, as the server named it.
    return new SurrealServerInternalError({
        ...base,
        kind,
        details: open(details),
    });
};

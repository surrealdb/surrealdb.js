/**
 * Reading the server's error out of a frame: its kind, its code, its message, the detail its kind
 * has and the chain of its causes.
 *
 * Ported from the 2.x reader, `packages/sdk/src/internal/parse-error.ts`, with one change: what
 * the server sent is checked before it is given a type. A detail is kept only when it is one of
 * the details its kind has, with the fields that detail has; otherwise it is `undefined`, so a
 * detail from a newer server is never passed on under a type that does not describe it.
 *
 * The detail unions are those of 2.2.2 (`packages/sdk/src/errors.ts`), which the client's errors
 * repeat. A type test asserts that each union here is the same type as the client's.
 *
 * Nothing here reads meaning out of a message. The kind decides.
 */
import type * as Sqon from "@surrealdb/sqon";

// ---------------------------------------------------------------------------------------------
// Kinds
// ---------------------------------------------------------------------------------------------

/** The server's ten error kinds. The one list from which the kind's type and readers follow. */
export const serverErrorKinds = [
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
] as const;
export type ServerErrorKind = (typeof serverErrorKinds)[number];

/**
 * The kind of an error from a server that sent no kind, by its JSON-RPC code. The table of 2.x,
 * `parse-error.ts:53-72`. A code that is not here is `Internal` (`parse-error.ts:82`).
 */
export const kindOfLegacyCode = {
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
} as const satisfies Readonly<Record<number, ServerErrorKind>>;

/** The code a server gives a method it does not serve. */
export const METHOD_NOT_FOUND = -32601;
/** The code a server gives a method it serves but does not allow. */
export const METHOD_NOT_ALLOWED = -32602;

// ---------------------------------------------------------------------------------------------
// Details, by kind
// ---------------------------------------------------------------------------------------------

/** Why a sign-in, a sign-up or a token was refused. */
export type AuthDetail =
    | { readonly kind: "TokenExpired" }
    | { readonly kind: "SessionExpired" }
    | { readonly kind: "InvalidAuth" }
    | { readonly kind: "UnexpectedAuth" }
    | { readonly kind: "MissingUserOrPass" }
    | { readonly kind: "NoSigninTarget" }
    | { readonly kind: "InvalidPass" }
    | { readonly kind: "TokenMakingFailed" }
    | { readonly kind: "InvalidSignup" }
    | { readonly kind: "InvalidRole"; readonly details: { readonly name: string } }
    | {
          readonly kind: "NotAllowed";
          readonly details: {
              readonly actor: string;
              readonly action: string;
              readonly resource: string;
          };
      };

export type ValidationDetail =
    | { readonly kind: "Parse" }
    | { readonly kind: "InvalidRequest" }
    | { readonly kind: "InvalidParams" }
    | { readonly kind: "NamespaceEmpty" }
    | { readonly kind: "DatabaseEmpty" }
    | { readonly kind: "InvalidParameter"; readonly details: { readonly name: string } }
    | { readonly kind: "InvalidContent"; readonly details: { readonly value: string } }
    | { readonly kind: "InvalidMerge"; readonly details: { readonly value: string } };

export type ConfigurationDetail =
    | { readonly kind: "LiveQueryNotSupported" }
    | { readonly kind: "BadLiveQueryConfig" }
    | { readonly kind: "BadGraphqlConfig" };

export type QueryDetail =
    | { readonly kind: "NotExecuted" }
    | {
          readonly kind: "TimedOut";
          readonly details: {
              readonly duration: Sqon.Duration | { readonly secs: number; readonly nanos: number };
          };
      }
    | { readonly kind: "Cancelled" }
    | { readonly kind: "TransactionConflict" };

export type SerializationDetail =
    | { readonly kind: "Serialization" }
    | { readonly kind: "Deserialization" };

export type NotAllowedDetail =
    | { readonly kind: "Scripting" }
    | { readonly kind: "Auth"; readonly details: AuthDetail }
    | { readonly kind: "Method"; readonly details: { readonly name: string } }
    | { readonly kind: "Function"; readonly details: { readonly name: string } }
    | { readonly kind: "Target"; readonly details: { readonly name: string } };

export type NotFoundDetail =
    | { readonly kind: "Method"; readonly details: { readonly name: string } }
    | { readonly kind: "Session"; readonly details: { readonly id: string | null } }
    | { readonly kind: "Table"; readonly details: { readonly name: string } }
    | { readonly kind: "Record"; readonly details: { readonly id: string } }
    | { readonly kind: "Namespace"; readonly details: { readonly name: string } }
    | { readonly kind: "Database"; readonly details: { readonly name: string } }
    | { readonly kind: "Transaction" };

export type AlreadyExistsDetail =
    | { readonly kind: "Session"; readonly details: { readonly id: string } }
    | { readonly kind: "Table"; readonly details: { readonly name: string } }
    | { readonly kind: "Record"; readonly details: { readonly id: string } }
    | { readonly kind: "Namespace"; readonly details: { readonly name: string } }
    | { readonly kind: "Database"; readonly details: { readonly name: string } };

export type ServerConnectionDetail =
    | { readonly kind: "Uninitialised" }
    | { readonly kind: "AlreadyConnected" };

/** The detail of a kind that has no union: a thrown error and an internal one. */
export interface OpenDetail {
    readonly kind: string;
    readonly details?: Readonly<Record<string, unknown>>;
}

/** The detail each kind has. */
export interface DetailByKind {
    readonly Validation: ValidationDetail;
    readonly Configuration: ConfigurationDetail;
    readonly Thrown: OpenDetail;
    readonly Query: QueryDetail;
    readonly Serialization: SerializationDetail;
    readonly NotAllowed: NotAllowedDetail;
    readonly NotFound: NotFoundDetail;
    readonly AlreadyExists: AlreadyExistsDetail;
    readonly Connection: ServerConnectionDetail;
    readonly Internal: OpenDetail;
}

// ---------------------------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------------------------

/**
 * The server's error as read from a frame. One variant for each kind, so a check of `kind`
 * narrows `details` to the details that kind has: a `NotFound` with a validation detail does not
 * compile.
 *
 * A kind this version does not know is read as `Internal`, and `sentKind` keeps the kind as the
 * server sent it. For every other kind `sentKind` is the kind.
 */
export type ServerErrorReport = {
    readonly [K in ServerErrorKind]: {
        readonly source: "server";
        readonly kind: K;
        readonly sentKind: K extends "Internal" ? string : K;
        /** The JSON-RPC code. `0` where the server gave none, as in a query's result. */
        readonly code: number;
        readonly message: string;
        readonly details: DetailByKind[K] | undefined;
        readonly cause: ServerErrorReport | undefined;
    };
}[ServerErrorKind];

/** The report of one kind. */
export type ReportOf<K extends ServerErrorKind> = Extract<ServerErrorReport, { readonly kind: K }>;

/** What the reader needs of `@surrealdb/sqon`: the class of the one value a detail can hold. */
export type DetailValues = Pick<typeof Sqon, "Duration">;

// ---------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------

/** A plain object from the wire, read as a map of fields. */
type Fields = Readonly<Record<string, unknown>>;

const isFields = (value: unknown): value is Fields =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const textOf = (fields: Fields, name: string): string | undefined => {
    const value = fields[name];
    return typeof value === "string" ? value : undefined;
};

/**
 * Readers of one detail union: one entry for every kind the union has, and no other. Each reads
 * the `details` the wire gave beside the kind, and gives `undefined` when they are not that
 * detail's fields.
 */
type DetailReaders<D extends { readonly kind: string }> = {
    readonly [K in D["kind"]]: (details: unknown) => Extract<D, { readonly kind: K }> | undefined;
};

/** A detail that has no fields. */
const bare =
    <const K extends string>(kind: K) =>
    (): { readonly kind: K } => ({ kind });

/** A detail whose fields are text. */
const texts =
    <const K extends string, const Names extends ReadonlyArray<string>>(kind: K, names: Names) =>
    (
        details: unknown,
    ):
        | { readonly kind: K; readonly details: { readonly [N in Names[number]]: string } }
        | undefined => {
        if (!isFields(details)) return undefined;
        const out: Record<string, string> = {};
        for (const name of names) {
            const value = textOf(details, name);
            if (value === undefined) return undefined;
            out[name] = value;
        }
        // type assertion: every name of `Names` was copied above as text, which the loop cannot
        // tell the compiler.
        return { kind, details: out as { readonly [N in Names[number]]: string } };
    };

/** Reads a detail of one union, by its kind. A kind the union does not have gives `undefined`. */
const reader =
    <D extends { readonly kind: string }>(readers: DetailReaders<D>) =>
    (raw: unknown): D | undefined => {
        if (!isFields(raw)) return undefined;
        const kind = textOf(raw, "kind");
        const table: Readonly<Partial<Record<string, (details: unknown) => D | undefined>>> =
            readers;
        if (kind === undefined || !Object.hasOwn(table, kind)) return undefined;
        return table[kind]?.(raw.details);
    };

const readAuth = reader<AuthDetail>({
    TokenExpired: bare("TokenExpired"),
    SessionExpired: bare("SessionExpired"),
    InvalidAuth: bare("InvalidAuth"),
    UnexpectedAuth: bare("UnexpectedAuth"),
    MissingUserOrPass: bare("MissingUserOrPass"),
    NoSigninTarget: bare("NoSigninTarget"),
    InvalidPass: bare("InvalidPass"),
    TokenMakingFailed: bare("TokenMakingFailed"),
    InvalidSignup: bare("InvalidSignup"),
    InvalidRole: texts("InvalidRole", ["name"]),
    NotAllowed: texts("NotAllowed", ["actor", "action", "resource"]),
});

const readOpen = (raw: unknown): OpenDetail | undefined => {
    if (!isFields(raw)) return undefined;
    const kind = textOf(raw, "kind");
    if (kind === undefined) return undefined;
    const details = raw.details;
    if (details === undefined || details === null) return { kind };
    return isFields(details) ? { kind, details } : undefined;
};

/** The readers of every kind's detail. It does not compile unless it has one for every kind. */
const detailReaders = (values: DetailValues) =>
    ({
        Validation: reader<ValidationDetail>({
            Parse: bare("Parse"),
            InvalidRequest: bare("InvalidRequest"),
            InvalidParams: bare("InvalidParams"),
            NamespaceEmpty: bare("NamespaceEmpty"),
            DatabaseEmpty: bare("DatabaseEmpty"),
            InvalidParameter: texts("InvalidParameter", ["name"]),
            InvalidContent: texts("InvalidContent", ["value"]),
            InvalidMerge: texts("InvalidMerge", ["value"]),
        }),
        Configuration: reader<ConfigurationDetail>({
            LiveQueryNotSupported: bare("LiveQueryNotSupported"),
            BadLiveQueryConfig: bare("BadLiveQueryConfig"),
            BadGraphqlConfig: bare("BadGraphqlConfig"),
        }),
        Thrown: readOpen,
        Query: reader<QueryDetail>({
            NotExecuted: bare("NotExecuted"),
            TimedOut: (details) => {
                if (!isFields(details)) return undefined;
                const duration = details.duration;
                if (duration instanceof values.Duration)
                    return { kind: "TimedOut", details: { duration } };
                if (
                    isFields(duration) &&
                    typeof duration.secs === "number" &&
                    typeof duration.nanos === "number"
                )
                    return {
                        kind: "TimedOut",
                        details: { duration: { secs: duration.secs, nanos: duration.nanos } },
                    };
                return undefined;
            },
            Cancelled: bare("Cancelled"),
            TransactionConflict: bare("TransactionConflict"),
        }),
        Serialization: reader<SerializationDetail>({
            Serialization: bare("Serialization"),
            Deserialization: bare("Deserialization"),
        }),
        NotAllowed: reader<NotAllowedDetail>({
            Scripting: bare("Scripting"),
            Auth: (details) => {
                const auth = readAuth(details);
                return auth === undefined ? undefined : { kind: "Auth", details: auth };
            },
            Method: texts("Method", ["name"]),
            Function: texts("Function", ["name"]),
            Target: texts("Target", ["name"]),
        }),
        NotFound: reader<NotFoundDetail>({
            Method: texts("Method", ["name"]),
            Session: (details) => {
                if (!isFields(details)) return undefined;
                const id = details.id;
                return typeof id === "string" || id === null
                    ? { kind: "Session", details: { id } }
                    : undefined;
            },
            Table: texts("Table", ["name"]),
            Record: texts("Record", ["id"]),
            Namespace: texts("Namespace", ["name"]),
            Database: texts("Database", ["name"]),
            Transaction: bare("Transaction"),
        }),
        AlreadyExists: reader<AlreadyExistsDetail>({
            Session: texts("Session", ["id"]),
            Table: texts("Table", ["name"]),
            Record: texts("Record", ["id"]),
            Namespace: texts("Namespace", ["name"]),
            Database: texts("Database", ["name"]),
        }),
        Connection: reader<ServerConnectionDetail>({
            Uninitialised: bare("Uninitialised"),
            AlreadyConnected: bare("AlreadyConnected"),
        }),
        Internal: readOpen,
    }) as const satisfies {
        readonly [K in ServerErrorKind]: (raw: unknown) => DetailByKind[K] | undefined;
    };

const isKind = (kind: string): kind is ServerErrorKind =>
    serverErrorKinds.some((known) => known === kind);

/** The kind of a legacy code, or `Internal`. */
const kindOfCode = (code: number): ServerErrorKind => {
    const table: Readonly<Partial<Record<number, ServerErrorKind>>> = kindOfLegacyCode;
    return table[code] ?? "Internal";
};

/** How deep a chain of causes is read. A longer chain is cut, so a frame cannot exhaust the stack. */
export const MAX_CAUSE_DEPTH = 32;

interface Parts {
    readonly kind: string | undefined;
    readonly code: number | undefined;
    readonly message: string;
    readonly details: unknown;
    readonly cause: unknown;
}

/**
 * Builds the report of one kind. A kind that is not known is `Internal`, and keeps what was sent
 * (`parse-error.ts:80-84`, `126-128`).
 */
const build = (values: DetailValues, parts: Parts, depth: number): ServerErrorReport => {
    const sent = parts.kind ?? kindOfCode(parts.code ?? Number.NaN);
    const code = parts.code ?? 0;
    const cause = depth < MAX_CAUSE_DEPTH ? readCause(values, parts.cause, depth + 1) : undefined;
    const readers = detailReaders(values);
    const kind: ServerErrorKind = isKind(sent) ? sent : "Internal";
    const base = { source: "server", code, message: parts.message, cause } as const;
    // One branch per kind, so each report is checked against its own variant.
    switch (kind) {
        case "Validation":
            return { ...base, kind, sentKind: kind, details: readers[kind](parts.details) };
        case "Configuration":
            return { ...base, kind, sentKind: kind, details: readers[kind](parts.details) };
        case "Thrown":
            return { ...base, kind, sentKind: kind, details: readers[kind](parts.details) };
        case "Query":
            return { ...base, kind, sentKind: kind, details: readers[kind](parts.details) };
        case "Serialization":
            return { ...base, kind, sentKind: kind, details: readers[kind](parts.details) };
        case "NotAllowed":
            return { ...base, kind, sentKind: kind, details: readers[kind](parts.details) };
        case "NotFound":
            return { ...base, kind, sentKind: kind, details: readers[kind](parts.details) };
        case "AlreadyExists":
            return { ...base, kind, sentKind: kind, details: readers[kind](parts.details) };
        case "Connection":
            return { ...base, kind, sentKind: kind, details: readers[kind](parts.details) };
        case "Internal":
            return { ...base, kind, sentKind: sent, details: readers[kind](parts.details) };
    }
};

/** A cause on the wire has a kind and a message, and no code (`parse-error.ts:18-23`, `92-101`). */
const readCause = (
    values: DetailValues,
    raw: unknown,
    depth: number,
): ServerErrorReport | undefined => {
    if (!isFields(raw)) return undefined;
    const message = textOf(raw, "message");
    if (message === undefined) return undefined;
    return build(
        values,
        {
            kind: textOf(raw, "kind") ?? "Internal",
            code: undefined,
            message,
            details: raw.details,
            cause: raw.cause,
        },
        depth,
    );
};

/**
 * Reads the `error` of an RPC answer: `{ code, message, kind?, details?, cause? }`, the old form
 * without a kind and the new form with one (`parse-error.ts:137-145`). Anything else is not an
 * error the server sent, and gives `undefined`: the caller reports a protocol fault.
 */
export const readRpcError = (values: DetailValues, raw: unknown): ServerErrorReport | undefined => {
    if (!isFields(raw)) return undefined;
    const message = textOf(raw, "message");
    const code = raw.code;
    if (message === undefined || typeof code !== "number") return undefined;
    return build(
        values,
        { kind: textOf(raw, "kind"), code, message, details: raw.details, cause: raw.cause },
        0,
    );
};

/**
 * Reads the error of one statement of a query's answer: `{ status: "ERR", result, kind?,
 * details?, cause? }`, whose message is in `result` and which has no code
 * (`parse-error.ts:152-178`).
 *
 * The server can put the whole detail, its own kind with it, inside `details`. When the inner
 * kind is the error's kind, the detail is the one inside (`parse-error.ts:156-169`).
 */
export const readQueryError = (
    values: DetailValues,
    raw: unknown,
): ServerErrorReport | undefined => {
    if (!isFields(raw) || raw.status !== "ERR") return undefined;
    const message = textOf(raw, "result");
    if (message === undefined) return undefined;
    const kind = textOf(raw, "kind") ?? "Internal";
    const wrapped = raw.details;
    const details =
        isFields(wrapped) && wrapped.kind === kind && isFields(wrapped.details)
            ? wrapped.details
            : wrapped;
    return build(values, { kind, code: 0, message, details, cause: raw.cause }, 0);
};

/**
 * The error a frame of a streamed query reports, as a buffered answer would report it: with a
 * code of `0`, which is what a statement's error carries there. An error with no kind keeps its
 * code, which is all that says what it is (`packages/sdk/src/internal/query-stream.ts:131-141`).
 */
export const readFrameError = (
    values: DetailValues,
    raw: unknown,
): ServerErrorReport | undefined => {
    const report = readRpcError(values, raw);
    if (report === undefined || !isFields(raw) || textOf(raw, "kind") === undefined) return report;
    return { ...report, code: 0 };
};

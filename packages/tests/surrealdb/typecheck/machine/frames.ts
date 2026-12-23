/**
 * Type tests of request framing and the reader of the server's errors
 * (`packages/connection/src/frames.ts`, `server-errors.ts`). Nothing here runs.
 *
 * The modules are imported by path until the machine's contract exports them.
 */

import type * as Client from "@surrealdb/effect";
import type * as Sqon from "@surrealdb/sqon";
import type { Types } from "effect";
import type {
    Answer,
    Dialect,
    FrameFault,
    Received,
    Wire,
    WireFormat,
} from "../../../../connection/src/frames.ts";
import type { CallId, Request } from "../../../../connection/src/index.ts";
import type * as Errors from "../../../../connection/src/server-errors.ts";

declare const wire: Wire;
declare const id: CallId;
declare const request: Request;
declare const valueCodec: Sqon.ValueCodec<Uint8Array>;
declare const shapedCodec: Sqon.ShapedCodec;
declare const received: Received;
declare const report: Errors.ServerErrorReport;

// ---- The detail unions are the client's, so the client can hand a detail on unchanged.

export const sameDetails: readonly [
    Types.Equals<Errors.AuthDetail, Client.AuthDetail>,
    Types.Equals<Errors.ValidationDetail, Client.ValidationDetail>,
    Types.Equals<Errors.ConfigurationDetail, Client.ConfigurationDetail>,
    // A timeout's detail holds a `Duration`, and the built client carries its own copy of that
    // class, so the two are compared without it: the other details, and the fields of this one.
    Types.Equals<
        Exclude<Errors.QueryDetail, { readonly kind: "TimedOut" }>,
        Exclude<Client.QueryDetail, { readonly kind: "TimedOut" }>
    >,
    Types.Equals<
        keyof Extract<Errors.QueryDetail, { readonly kind: "TimedOut" }>["details"]["duration"],
        keyof Extract<Client.QueryDetail, { readonly kind: "TimedOut" }>["details"]["duration"]
    >,
    Types.Equals<Errors.SerializationDetail, Client.SerializationDetail>,
    Types.Equals<Errors.NotAllowedDetail, Client.NotAllowedDetail>,
    Types.Equals<Errors.NotFoundDetail, Client.NotFoundDetail>,
    Types.Equals<Errors.AlreadyExistsDetail, Client.AlreadyExistsDetail>,
    Types.Equals<Errors.ServerConnectionDetail, Client.ServerConnectionDetail>,
    Types.Equals<Errors.OpenDetail, Client.OpenDetail>,
] = [true, true, true, true, true, true, true, true, true, true, true];

/** A fault of a frame is one of the client's reasons for a protocol error. */
export const faultIsAReason: Types.Equals<
    Extract<Client.ProtocolReason, FrameFault>,
    FrameFault
> = true;

/** Each kind has one of the client's server failures, and every one of those has a kind. */
const tagOfKind = {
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
} as const satisfies { readonly [K in Errors.ServerErrorKind]: Client.ServerFailure["_tag"] };
export const everyTagHasAKind: Types.Equals<
    (typeof tagOfKind)[Errors.ServerErrorKind],
    Client.ServerFailure["_tag"]
> = true;

// ---- What is allowed.

export const allowed = {
    shaped: { format: "shaped", codec: shapedCodec } satisfies Dialect,
    plain: { format: "cbor.2", codec: valueCodec } satisfies Dialect,
    // A shaped codec reads `cbor.2`, so it may stand for one.
    shapedReadsCbor2: { format: "cbor.2", codec: shapedCodec } satisfies Dialect,
    framed: wire.frame(id, request, "frames"),
    narrowed:
        report.kind === "NotFound" && report.details?.kind === "Table"
            ? report.details.details.name
            : undefined,
    internalKeepsTheSentKind: report.kind === "Internal" ? (report.sentKind satisfies string) : "",
};

// ---- What must not compile.

/** A socket on `shaped` needs the codec that reads blocks. */
// @ts-expect-error a plain codec cannot read the blocks of `shaped`
export const shapedWithoutBlocks: Dialect = { format: "shaped", codec: valueCodec };

/** A format is one of the three. */
// @ts-expect-error `json` is not a format of this client
export const json: WireFormat = "json";

/** A call is framed by the id the machine made, not by a number. */
// @ts-expect-error a number is not a call's id
wire.frame(1, request, "reply");

/** What a call expects back is one of two. */
// @ts-expect-error a call expects a reply or frames
wire.frame(id, request, "stream");

/** A kind has only its own details. */
export const wrongDetail: Errors.ReportOf<"NotFound"> = {
    source: "server",
    kind: "NotFound",
    sentKind: "NotFound",
    code: 0,
    message: "",
    // @ts-expect-error a parse failure is a detail of `Validation`, not of `NotFound`
    details: { kind: "Parse" },
    cause: undefined,
};

/** A known kind is sent as itself: only `Internal` keeps another name. */
export const renamed: Errors.ReportOf<"Query"> = {
    source: "server",
    kind: "Query",
    // @ts-expect-error a query error was sent as `Query`
    sentKind: "Novel",
    code: 0,
    message: "",
    details: undefined,
    cause: undefined,
};

/** A detail's fields are what its kind has. */
export const missingName: Errors.NotFoundDetail = {
    kind: "Table",
    // @ts-expect-error a table that was not found is named
    details: {},
};

/** An answer that failed holds no value. */
// @ts-expect-error a failed answer has an error and no value
export const failedWithValue: Answer = { ok: false, value: 1 };

/** Only a stream's frames say whether they are its last. */
export const lastOfAReply =
    // @ts-expect-error a reply has no `last`
    received.kind === "reply" ? received.last : undefined;

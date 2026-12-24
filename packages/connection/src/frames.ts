/**
 * Request framing and response routing for one socket.
 *
 * A wire is made when a socket opens and is dropped with it. It holds what a socket has and the
 * next one must not: the ids it framed and the shape scopes of the `shaped` format. So a reply on
 * a new socket cannot be routed to a call of an old one, and a shape that an old socket announced
 * is never read on a new one (`packages/sdk/src/engine/websocket.ts:207-209`).
 *
 * The rules are those of the 2.x engine, cited by file and line in
 * `packages/sdk/src/engine/websocket.ts` and `packages/sdk/src/internal/`. The changes are that
 * nothing is thrown, a frame is checked before it is given a type, and a frame names its call
 * only through an id this wire framed, so no call id is ever made out of what the server sent.
 *
 * This module imports nothing from `@surrealdb/sqon` at run time. The codecs and the few classes
 * it needs are given to it, so the client's one copy of the value classes is the one used, and
 * `instanceof` holds across the package.
 */
import type * as Sqon from "@surrealdb/sqon";
import type { CallId, LiveQueryId, Request } from "./index.ts";
import { type DetailValues, readRpcError, type ServerErrorReport } from "./server-errors.ts";

// ---------------------------------------------------------------------------------------------
// Formats and codecs
// ---------------------------------------------------------------------------------------------

/**
 * The formats of the RPC wire, by their subprotocol names (`internal/cbor-format.ts:4-35`).
 * `cbor` is what every server speaks. `cbor.2` adds the tags of sized numbers. `shaped` is
 * `cbor.2` with each list of rows written as a block of tag 57.
 */
export const wireFormats = ["cbor", "cbor.2", "shaped"] as const;
export type WireFormat = (typeof wireFormats)[number];

/** The codecs a client was configured with. Only `cbor` is required. */
export interface Codecs {
    readonly cbor: Sqon.ValueCodec<Uint8Array>;
    readonly cbor2?: Sqon.ValueCodec<Uint8Array> | undefined;
    readonly shaped?: Sqon.ShapedCodec | undefined;
}

/**
 * The format a socket settled on, with the one codec that reads it. `shaped` comes only with a
 * shaped codec, so a socket on `shaped` whose blocks nothing can read cannot be described.
 */
export type Dialect =
    | { readonly format: "shaped"; readonly codec: Sqon.ShapedCodec }
    | { readonly format: "cbor" | "cbor.2"; readonly codec: Sqon.ValueCodec<Uint8Array> };

/**
 * The dialect of a socket, from the subprotocol the server picked (`internal/cbor-format.ts:76-93`,
 * `engine/websocket.ts:743-745`). `shaped` needs a shaped codec. For `cbor.2` the `cbor.2` codec
 * is used, or else the shaped codec, which reads `cbor.2`, or else plain `cbor`. Any other name,
 * the empty one a socket reports when the server picked none included, is plain `cbor`.
 */
export const dialectOf = (codecs: Codecs, protocol: string): Dialect => {
    if (protocol === "shaped" && codecs.shaped !== undefined)
        return { format: "shaped", codec: codecs.shaped };
    if (protocol === "cbor.2")
        return { format: "cbor.2", codec: codecs.cbor2 ?? codecs.shaped ?? codecs.cbor };
    return { format: "cbor", codec: codecs.cbor };
};

/**
 * What the wire needs of `@surrealdb/sqon` at run time: the classes it checks a frame's values
 * against, makes a scope from, or encodes an id as. Pass the module itself:
 * `import * as Sqon from "@surrealdb/sqon"`.
 */
export type WireValues = DetailValues &
    Pick<typeof Sqon, "BlockReader" | "ShapedBlock" | "Uuid" | "RecordId">;

// ---------------------------------------------------------------------------------------------
// What a wire gives back
// ---------------------------------------------------------------------------------------------

/** Why a frame could not be read. The names are the client's `protocolReasons`. */
export type FrameFault = "unreadable-frame" | "unexpected-answer";

/**
 * Why what the server sent broke the protocol: a frame that could not be read, or the frames of a
 * streamed query that broke its rules (`broken-stream`). The names are the client's
 * `protocolReasons`.
 */
export type ProtocolReason = FrameFault | "broken-stream";

/** The client could not read what the server sent. */
export interface ProtocolFault {
    readonly source: "protocol";
    readonly reason: ProtocolReason;
    readonly cause: unknown;
}

/** Why a call failed, as read from its frame: the server's error, or a frame that was not one. */
export type CallError = ServerErrorReport | ProtocolFault;

/** The answer to one buffered call. */
export type Answer =
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly error: CallError };

/** What a frame of a streamed query holds, before its own rules (`streams.ts`) are applied. */
export type StreamPayload =
    /** An object tagged with the key `stream`: a frame (`internal/query-stream.ts:148-151`). */
    | { readonly kind: "frame"; readonly frame: Readonly<Record<string, unknown>> }
    /** The server answered the request with an error instead of a frame. */
    | { readonly kind: "refused"; readonly error: CallError };

/** The actions of a live notification (`types/live.ts:3`). */
export const liveActions = ["CREATE", "UPDATE", "DELETE", "KILLED"] as const;
export type LiveAction = (typeof liveActions)[number];

/** One live notification. `KILLED` ends the query and carries no record. */
export type LiveNotification =
    | {
          readonly queryId: LiveQueryId;
          readonly action: Exclude<LiveAction, "KILLED">;
          readonly record: Sqon.RecordId;
          readonly value: unknown;
      }
    | { readonly queryId: LiveQueryId; readonly action: "KILLED" };

/**
 * What one message from the socket was.
 *
 * - `reply`: the answer to a buffered call this wire framed. The wire forgets the call.
 * - `stream`: a frame of a streamed query this wire framed. `last` is true when nothing more can
 *   follow it, and the wire has then forgotten the stream and ended its scope.
 * - `live`: a live notification.
 * - `unknown-call`: a message with an id this wire did not frame, or framed and has forgotten.
 * - `fault`: a message that names no call and could not be read.
 */
export type Received<Owner = unknown> =
    | { readonly kind: "reply"; readonly id: CallId<Owner>; readonly answer: Answer }
    | {
          readonly kind: "stream";
          readonly id: CallId<Owner>;
          readonly payload: StreamPayload;
          readonly last: boolean;
      }
    | { readonly kind: "live"; readonly notification: LiveNotification }
    | { readonly kind: "unknown-call" }
    | { readonly kind: "fault"; readonly fault: ProtocolFault };

/** What a call expects back: one reply, or the frames of a stream. */
export type Expects = "reply" | "frames";

/** The bytes of a request, or why it could not be framed. Nothing was sent either way but `ok`. */
export type Framed =
    | { readonly ok: true; readonly bytes: Uint8Array }
    /** The codec refused a value of the request. */
    | { readonly ok: false; readonly reason: "encode"; readonly cause: unknown }
    /** This wire framed the id already. A call is framed once on a socket. */
    | { readonly ok: false; readonly reason: "framed" };

export interface Wire<Owner = unknown> {
    readonly format: WireFormat;
    /**
     * Frames a request under its call's id. The id is written as decimal text, as 2.x writes it
     * (`internal/get-incremental-id.ts`), and the wire remembers what the call expects back.
     */
    frame(id: CallId<Owner>, request: Request, expects: Expects): Framed;
    /** Reads one message from the socket and says where it goes. */
    read(data: unknown): Received<Owner>;
    /**
     * Forgets a call this wire framed, so that a late answer to it is `unknown-call`. A stream is
     * not forgotten here: its frames are still routed, and discarded, until its last one
     * (`engine/websocket.ts:636-653`).
     */
    forget(id: CallId<Owner>): void;
    /** Ends the shape scope of a live query: it was killed (`engine/websocket.ts:999-1003`). */
    endLive(id: LiveQueryId): void;
}

/** The text a call's id is written as. A `query_cancel` names a stream by it. */
export const wireIdOf = <Owner>(id: CallId<Owner>): string => String(id);

// ---------------------------------------------------------------------------------------------
// The wire
// ---------------------------------------------------------------------------------------------

type Fields = Readonly<Record<string, unknown>>;

/** A plain object: what an envelope is (`engine/websocket.ts:922-930`). */
const isPlain = (value: unknown): value is Fields =>
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype;

const fault = (reason: FrameFault, cause: unknown): ProtocolFault => ({
    source: "protocol",
    reason,
    cause,
});

const isLiveAction = (value: unknown): value is LiveAction =>
    liveActions.some((action) => action === value);

/**
 * The one row a block read for a notification holds (`engine/websocket.ts:1048-1059`). A block is
 * read as a list of rows and a notification carries one record, so a block of one row is that
 * row. A list of another length is handed back as it is.
 */
const unwrapRow = (read: unknown, original: unknown): unknown => {
    if (read === original || !Array.isArray(read)) return read;
    return read.length === 1 ? read[0] : read;
};

interface Route<Owner> {
    readonly id: CallId<Owner>;
    readonly expects: Expects;
}

export interface WireOptions {
    readonly dialect: Dialect;
    readonly values: WireValues;
}

/** Makes the wire of one socket. */
export const openWire = <Owner = unknown>({ dialect, values }: WireOptions): Wire<Owner> => {
    /** The calls this wire framed and has not forgotten, by the text of their id. */
    const routes = new Map<string, Route<Owner>>();
    /** The shape scopes of the streams and live queries of this socket, by their id. */
    const scopes = new Map<string, Sqon.BlockReader>();

    const scope = (key: string): Sqon.BlockReader => {
        const known = scopes.get(key);
        if (known !== undefined) return known;
        const made = new values.BlockReader();
        scopes.set(key, made);
        return made;
    };

    /**
     * `value` with each block in it read as rows, in the scope `key` names, or in a scope of its
     * own when there is no key (`internal/shaped.ts:40-80`, `engine/websocket.ts:1031-1045`). A
     * block reaches a value only through tag 57, which only the shaped codec decodes, so user
     * data cannot imitate one. The walk enters arrays and plain objects only.
     */
    const readBlocks = (value: unknown, key: string | undefined): unknown => {
        if (dialect.format !== "shaped") return value;
        const codec = dialect.codec;
        const reader = key === undefined ? new values.BlockReader() : scope(key);
        const walk = (item: unknown): unknown => {
            if (item instanceof values.ShapedBlock) return codec.rows(item, reader);
            if (Array.isArray(item)) {
                let changed = false;
                const out = item.map((each) => {
                    const resolved = walk(each);
                    if (resolved !== each) changed = true;
                    return resolved;
                });
                return changed ? out : item;
            }
            if (isPlain(item)) {
                let changed = false;
                const out: Record<string, unknown> = {};
                for (const [name, each] of Object.entries(item)) {
                    const resolved = walk(each);
                    if (resolved !== each) changed = true;
                    out[name] = resolved;
                }
                return changed ? out : item;
            }
            return item;
        };
        return walk(value);
    };

    /** `value` read in a scope, with a block that cannot be read reported as a fault. */
    const resolve = (
        value: unknown,
        key: string | undefined,
    ):
        | { readonly ok: true; readonly value: unknown }
        | { readonly ok: false; readonly fault: ProtocolFault } => {
        try {
            return { ok: true, value: readBlocks(value, key) };
        } catch (cause) {
            return { ok: false, fault: fault("unreadable-frame", cause) };
        }
    };

    /** The error of an answer, or a fault when it is not an error the server sends. */
    const errorOf = (raw: unknown): CallError =>
        readRpcError(values, raw) ?? fault("unexpected-answer", raw);

    const frame = (id: CallId<Owner>, request: Request, expects: Expects): Framed => {
        const key = wireIdOf(id);
        if (routes.has(key)) return { ok: false, reason: "framed" };
        try {
            // The fields are written only when they are present, as 2.x writes a transaction
            // (`engine/websocket.ts:576-589`). A session and a transaction are UUIDs on the wire.
            const envelope: Record<string, unknown> = { id: key, method: request.method };
            if (request.params !== undefined) envelope.params = request.params;
            if (request.session !== undefined) envelope.session = new values.Uuid(request.session);
            if (request.txn !== undefined) envelope.txn = new values.Uuid(request.txn);
            const bytes = dialect.codec.encode(envelope);
            // Registered after the request is framed, so a request that could not be framed
            // leaves nothing to route (`engine/websocket.ts:573-575`).
            routes.set(key, { id, expects });
            return { ok: true, bytes };
        } catch (cause) {
            return { ok: false, reason: "encode", cause };
        }
    };

    /** A message with an id: the answer to a call this wire framed (`engine/websocket.ts:961-993`). */
    const routeAnswer = (key: string, envelope: Fields): Received<Owner> => {
        const route = routes.get(key);
        if (route === undefined) return { kind: "unknown-call" };
        if (route.expects === "reply") {
            routes.delete(key);
            // A buffered answer is its own scope: nothing follows it that could name its shapes.
            const read = resolve(envelope, undefined);
            if (!read.ok)
                return { kind: "reply", id: route.id, answer: { ok: false, error: read.fault } };
            const answer = isPlain(read.value) ? read.value : envelope;
            return "error" in answer && answer.error !== undefined && answer.error !== null
                ? {
                      kind: "reply",
                      id: route.id,
                      answer: { ok: false, error: errorOf(answer.error) },
                  }
                : { kind: "reply", id: route.id, answer: { ok: true, value: answer.result } };
        }
        return routeFrame(key, route.id, envelope);
    };

    /**
     * A frame of a stream. Every frame of one stream shares a scope. An error, or anything that is
     * not a frame, is the last thing a stream receives, and so is a frame of kind `end`
     * (`engine/websocket.ts:704-737`). After the last one the stream and its scope are forgotten.
     */
    const routeFrame = (key: string, id: CallId<Owner>, envelope: Fields): Received<Owner> => {
        const last = (payload: StreamPayload): Received<Owner> => {
            routes.delete(key);
            scopes.delete(key);
            return { kind: "stream", id, payload, last: true };
        };
        if ("error" in envelope && envelope.error !== undefined && envelope.error !== null)
            return last({ kind: "refused", error: errorOf(envelope.error) });
        const read = resolve(envelope.result, key);
        if (!read.ok) return last({ kind: "refused", error: read.fault });
        const result = read.value;
        if (!isPlain(result) || typeof result.stream !== "string")
            return last({ kind: "refused", error: fault("unexpected-answer", result) });
        if (result.stream === "end") return last({ kind: "frame", frame: result });
        return { kind: "stream", id, payload: { kind: "frame", frame: result }, last: false };
    };

    /** A message without an id: a live notification (`engine/websocket.ts:995-1028`, `1116-1133`). */
    const routeLive = (envelope: Fields): Received<Owner> => {
        const message = envelope.result;
        if (
            !isPlain(message) ||
            !(message.id instanceof values.Uuid) ||
            !isLiveAction(message.action)
        )
            return { kind: "fault", fault: fault("unexpected-answer", envelope) };
        // type assertion: the id of a live query is read from the server's frame, which is where
        // a brand that only the server makes is given its type. It was checked to be a UUID.
        const queryId = message.id.toString() as LiveQueryId;
        if (message.action === "KILLED") {
            // The query is over, and so is the scope its shapes lived in.
            scopes.delete(queryId);
            return { kind: "live", notification: { queryId, action: "KILLED" } };
        }
        // The value may be anything the server can send, a scalar too: a live query that selects
        // `VALUE field` notifies the field alone. 2.2.2 took only an object and dropped the rest
        // (`engine/websocket.ts:1116-1133`, D39). A notification with no value at all is refused.
        if (!("result" in message) || !(message.record instanceof values.RecordId))
            return { kind: "fault", fault: fault("unexpected-answer", envelope) };
        // Every notification of one live query shares a scope for the life of the query on this
        // socket.
        const read = resolve(message.result, queryId);
        if (!read.ok) return { kind: "fault", fault: read.fault };
        return {
            kind: "live",
            notification: {
                queryId,
                action: message.action,
                record: message.record,
                value:
                    dialect.format === "shaped"
                        ? unwrapRow(read.value, message.result)
                        : read.value,
            },
        };
    };

    const read = (data: unknown): Received<Owner> => {
        // Binary frames only (`engine/websocket.ts:949-959`).
        const bytes =
            data instanceof Uint8Array
                ? data
                : data instanceof ArrayBuffer
                  ? new Uint8Array(data)
                  : undefined;
        if (bytes === undefined) return { kind: "fault", fault: fault("unreadable-frame", data) };
        let decoded: unknown;
        try {
            decoded = dialect.codec.decode(bytes);
        } catch (cause) {
            return { kind: "fault", fault: fault("unreadable-frame", cause) };
        }
        if (!isPlain(decoded)) return { kind: "fault", fault: fault("unexpected-answer", decoded) };
        // Only a message with an id is an answer, and only by the id is a frame known to be a
        // stream's: never by the shape of its payload, which user data could imitate
        // (`engine/websocket.ts:962-966`).
        const key = decoded.id;
        if (typeof key === "string") return routeAnswer(key, decoded);
        return routeLive(decoded);
    };

    const forget = (id: CallId<Owner>): void => {
        const key = wireIdOf(id);
        const route = routes.get(key);
        if (route?.expects === "reply") routes.delete(key);
    };

    const endLive = (id: LiveQueryId): void => {
        scopes.delete(id);
    };

    return { format: dialect.format, frame, read, forget, endLive };
};

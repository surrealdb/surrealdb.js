/**
 * A custom API call through the server's `/api/:namespace/:database` endpoint, as 2.2.2's
 * `apiOverHttp` makes it (`engine/rpc.ts`): unlike `api::invoke`, it needs no right to run a
 * query. It goes through `Capability.Endpoints`, with the session's namespace and database in the
 * path and its token in the headers, and reads the answer by its content type.
 *
 * Internal: not exported from the entry.
 */
import { CborCodec, jsonify } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import type { ApiResponse } from "../Api.ts";
import type { Database, Namespace } from "../Brand.ts";
import * as Capability from "../Capability.ts";
import {
    type SurrealConnectionUnavailableError,
    SurrealEncodeError,
    type SurrealEndpointTerminatedError,
    SurrealProtocolError,
    type SurrealTimeoutError,
    SurrealUsageError,
} from "../errors.ts";
import { CurrentRequestTimeout } from "../RequestTimeout.ts";
import { type Route, sameConnection } from "../Route.ts";
import type { EndpointBody, EndpointRequest } from "../transport/Transport.ts";

/** What the endpoint reads of the session: the namespace and the database it selected. */
export interface Selection {
    readonly namespace: Effect.Effect<Namespace | undefined>;
    readonly database: Effect.Effect<Database | undefined>;
}

/** What one call sends, already checked. */
export interface Sent {
    readonly target: string;
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly parameters: Readonly<Record<string, string>>;
    readonly body: unknown;
}

/** What a call through the endpoint can fail with, beyond the failures of every call. */
export type EndpointCallFailure =
    | SurrealConnectionUnavailableError
    | SurrealEndpointTerminatedError
    | SurrealTimeoutError<true>
    | SurrealTimeoutError<false>
    | SurrealUsageError
    | SurrealEncodeError
    | SurrealProtocolError;

const methods = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "TRACE"] as const;
type Method = (typeof methods)[number];
const isMethod = (method: string): method is Method => methods.some((known) => known === method);

const isDotSegment = (segment: string) => segment === "." || segment === "..";

/** The media type of a `Content-Type`, without its parameters, in lower case. */
export const mediaType = (value: string | null | undefined): string | undefined =>
    value?.split(";")[0]?.trim().toLowerCase() || undefined;

const isJson = (type: string) => type === "application/json" || type.endsWith("+json");

/** A header by its name, whatever its case. */
const headerOf = (headers: Readonly<Record<string, string>>, name: string) =>
    Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];

const cbor = new CborCodec({});
const utf8 = new TextDecoder();

const refused = (path: string, reason: string) =>
    new SurrealEncodeError({ path, cause: { reason } });

/**
 * The body as 2.2.2 sends it: CBOR by default; for another content type, JSON of the value for a
 * JSON type, and text or bytes as they are. Anything else cannot be sent with that type.
 */
const payloadOf = (
    body: unknown,
    type: string,
): Effect.Effect<EndpointBody | undefined, SurrealEncodeError> =>
    Effect.suspend(() => {
        if (body === undefined) return Effect.succeed(undefined);
        if (type === "application/cbor") {
            return Effect.try({
                try: () => cbor.encode(body),
                catch: (cause) => new SurrealEncodeError({ path: "body", cause }),
            });
        }
        if (isJson(type)) return Effect.succeed(JSON.stringify(jsonify(body)));
        if (typeof body === "string" || body instanceof Uint8Array) return Effect.succeed(body);
        return Effect.fail(refused("body", "not-text-or-bytes-for-content-type"));
    });

/**
 * The answer's body, read by its content type as 2.2.2 reads it, but for JSON: CBOR decoded, text
 * and JSON as text, anything else as bytes, and nothing as no body.
 */
export const bodyOfAnswer = (
    bytes: Uint8Array,
    type: string | undefined,
): Effect.Effect<unknown, SurrealProtocolError> => {
    if (bytes.length === 0) return Effect.succeed(undefined);
    if (type === "application/cbor") {
        return Effect.try({
            try: () => cbor.decode<unknown>(bytes),
            catch: (cause) => new SurrealProtocolError({ reason: "unreadable-frame", cause }),
        });
    }
    // JSON is given as its text, as other text is: the client parses no JSON, whose answer is
    // `any` (decision 10). A call reads it with a decoder that parses JSON text.
    if (type !== undefined && (isJson(type) || type.startsWith("text/"))) {
        return Effect.succeed(utf8.decode(bytes));
    }
    return Effect.succeed(bytes);
};

/** Sends one call to the endpoint, once it is admitted, and reads its answer. */
export const viaEndpoint = (
    route: Route,
    at: Selection,
    sent: Sent,
): Effect.Effect<ApiResponse<unknown>, EndpointCallFailure, Capability.Endpoints> =>
    Effect.gen(function* () {
        const endpoints = yield* Capability.Endpoints;
        if (!sameConnection(route, endpoints)) {
            return yield* new SurrealUsageError({ reason: "other-connection" });
        }
        const namespace = yield* at.namespace;
        const database = yield* at.database;
        if (namespace === undefined || database === undefined) {
            return yield* refused("namespace", "no-namespace-or-database");
        }
        if (isDotSegment(namespace) || isDotSegment(database)) {
            return yield* refused("namespace", "dot-segment");
        }
        const method = sent.method.toUpperCase();
        if (!isMethod(method)) return yield* refused("method", "unknown-method");
        if ((method === "GET" || method === "HEAD") && sent.body !== undefined) {
            return yield* refused("body", "body-with-get-or-head");
        }
        // Every segment is encoded, so a path cannot replace the origin, the query or the fragment.
        const segments = sent.target.split("/").filter(Boolean);
        if (segments.some(isDotSegment)) return yield* refused("path", "dot-segment");
        const path: `/${string}` = `/api/${encodeURIComponent(namespace)}/${encodeURIComponent(database)}/${segments.map(encodeURIComponent).join("/")}`;
        const type = mediaType(headerOf(sent.headers, "content-type")) ?? "application/cbor";
        const body = yield* payloadOf(sent.body, type);
        const headers =
            body !== undefined && headerOf(sent.headers, "content-type") === undefined
                ? { ...sent.headers, "Content-Type": "application/cbor" }
                : sent.headers;
        // A call's limit, else the client's: the endpoint is asked beside the client's own limit
        // of a call (`Surreal.layer` over a transport that applies none), so it carries it, and
        // an api call is not long running as an import is (decision 19).
        const limit = (yield* Effect.service(CurrentRequestTimeout)) ?? route.requestTimeout;
        const recheck = route.recheck ?? (() => undefined);
        const request: EndpointRequest = {
            method,
            path,
            search: Object.entries(sent.parameters),
            headers,
            recheck,
            // The API's handler runs before it answers: its 401 is its answer, never a refusal.
            ownAnswer: true,
            ...(route.session === undefined ? {} : { session: route.session }),
            ...(body === undefined ? {} : { body }),
            ...(limit === undefined ? {} : { timeout: limit }),
        };
        const answer = yield* endpoints.request(request);
        const answered = yield* bodyOfAnswer(answer.body, mediaType(answer.contentType));
        const ok = answer.status >= 200 && answer.status < 300;
        // Every header of the answer, as 2.2.2 gave them; a scripted answer that names none has
        // its content type.
        const answeredHeaders: Record<string, string> = { ...answer.headers };
        if (answer.headers === undefined && answer.contentType !== null) {
            answeredHeaders["content-type"] = answer.contentType;
        }
        const read = { ok, status: answer.status, headers: Object.freeze(answeredHeaders) };
        const response: ApiResponse<unknown> = { ...read, body: answered };
        return Object.freeze(response);
    });

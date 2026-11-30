/**
 * The rules of the HTTP transport that need no request to be made: its endpoints, its headers,
 * the format negotiation and the shape of a call's body.
 *
 * Ported from 2.2.2: `packages/sdk/src/engine/http.ts:77-430` (headers, formats, the methods HTTP
 * does not send, the session's variables), `packages/sdk/src/internal/http.ts:146-170` (the
 * default headers and the namespace and database headers), `packages/sdk/src/engine/rpc.ts`
 * (the endpoints beside `/rpc`) and `packages/sdk/src/internal/cbor-format.ts` (the media types).
 *
 * Pure: no `fetch`. Of Effect only `Redacted`, to expose a token into its header and nowhere else.
 */
import * as Redacted from "effect/Redacted";
import type { AccessToken, Database, Namespace } from "../Brand.ts";
import type { RpcMethod } from "../errors.ts";
import type { HttpUrl, WebSocketUrl } from "../Url.ts";

// ---------------------------------------------------------------------------------------------
// Formats
// ---------------------------------------------------------------------------------------------

/** `cbor` as an HTTP media type. */
export const CBOR_MEDIA_TYPE = "application/cbor";
/** `cbor.2` as an HTTP media type: the CBOR media type at version 2. */
export const CBOR2_MEDIA_TYPE = "application/cbor; v=2";

/**
 * Whether a `Content-Type` is `cbor.2`: `application/cbor` with the parameter `v=2`, among any
 * others and however it is spaced or cased (`cbor-format.ts:67-73`).
 */
export const isCbor2MediaType = (contentType: string | null): boolean =>
    contentType !== null && /^application\/cbor\s*;(.*;)?\s*v\s*=\s*2\s*(;|$)/i.test(contentType);

/** `shaped` as an HTTP media type (`cbor-format.ts:44`). */
export const SHAPED_MEDIA_TYPE = "application/vnd.surrealdb.shaped";

/** Whether a `Content-Type` is `shaped`, however it is cased (`cbor-format.ts:57-62`). */
export const isShapedMediaType = (contentType: string | null): boolean =>
    contentType !== null &&
    /^application\/vnd\.surrealdb\.shaped\s*(;|$)/i.test(contentType.trimStart());

/** Which of the optional codecs a transport was given. */
export interface Offered {
    readonly cbor2: boolean;
    readonly shaped: boolean;
}

/**
 * What one connection has learned of its server's formats (`engine/http.ts:76-94`).
 *
 * - `cbor2`: an answer came in `cbor.2` or `shaped`. Until then requests are written in plain
 *   `cbor`, which every server reads, and ask for `cbor.2` back: a server before 4.0 answers in
 *   `cbor`, one that speaks `cbor.2` turns this on.
 * - `shapedConfirmed`: an answer came in `shaped`, which alone shows the server was built with
 *   the format and so reads a block in a request body. Bodies are written as blocks from then on.
 * - `shapedUnavailable`: an answer to a `shaped` Accept came in neither format, so the server
 *   lacks it, and it is not asked for again.
 */
export interface Negotiation {
    readonly cbor2: boolean;
    readonly shapedConfirmed: boolean;
    readonly shapedUnavailable: boolean;
}

export const initialNegotiation: Negotiation = Object.freeze({
    cbor2: false,
    shapedConfirmed: false,
    shapedUnavailable: false,
});

/** The format of a request body, and the one asked for back. */
export interface Formats {
    readonly contentType: string;
    readonly accept: string;
}

/**
 * The headers of the format of one request (`engine/http.ts:364-377`). Without a `cbor.2` or a
 * `shaped` codec both are plain `cbor`. Only a server from 4.0 admits an Accept that differs from
 * the Content-Type, so `shaped` is asked for only once a `cbor.2` answer has shown it to be one.
 */
export const formatsFor = (offered: Offered, negotiation: Negotiation): Formats =>
    offered.cbor2 || offered.shaped
        ? {
              contentType: negotiation.cbor2 ? CBOR2_MEDIA_TYPE : CBOR_MEDIA_TYPE,
              accept:
                  offered.shaped && negotiation.cbor2 && !negotiation.shapedUnavailable
                      ? SHAPED_MEDIA_TYPE
                      : CBOR2_MEDIA_TYPE,
          }
        : { contentType: CBOR_MEDIA_TYPE, accept: CBOR_MEDIA_TYPE };

/** The format a request body is written in (`engine/http.ts:352-359`). */
export const bodyFormatOf = (
    offered: Offered,
    negotiation: Negotiation,
): "shaped" | "cbor2" | "cbor" =>
    negotiation.shapedConfirmed && offered.shaped
        ? "shaped"
        : negotiation.cbor2 && offered.cbor2
          ? "cbor2"
          : "cbor";

/** The format an answer is read in, from its `Content-Type` (`engine/http.ts:384-385`). */
export const answerFormatOf = (
    offered: Offered,
    contentType: string | null,
): "shaped" | "cbor2" | "cbor" =>
    offered.shaped && isShapedMediaType(contentType)
        ? "shaped"
        : isCbor2MediaType(contentType)
          ? "cbor2"
          : "cbor";

/** What an answer teaches the requests after it (`engine/http.ts:384-397`). */
export const learn = (
    offered: Offered,
    negotiation: Negotiation,
    contentType: string | null,
): Negotiation => {
    const answer = answerFormatOf(offered, contentType);
    // A shaped answer is written in cbor.2, so a server that gives one speaks that too.
    const cbor2 = negotiation.cbor2 || (answer !== "cbor" && offered.cbor2);
    // A server that writes blocks is one built with the format, so it reads them too.
    const shapedConfirmed = negotiation.shapedConfirmed || answer === "shaped";
    // A server built without the format answers a shaped Accept in plain cbor rather than
    // refusing it. Nothing says so but the answer itself, so the ask stops after the first one.
    const shapedUnavailable =
        negotiation.shapedUnavailable || (answer === "cbor" && offered.shaped && cbor2);
    return cbor2 === negotiation.cbor2 &&
        shapedConfirmed === negotiation.shapedConfirmed &&
        shapedUnavailable === negotiation.shapedUnavailable
        ? negotiation
        : Object.freeze({ cbor2, shapedConfirmed, shapedUnavailable });
};

// ---------------------------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------------------------

/** The endpoints of a server beside `/rpc`, under the same base path. */
export type Endpoint =
    | { readonly kind: "rpc" }
    | { readonly kind: "health" }
    | { readonly kind: "import" }
    | { readonly kind: "export" }
    | { readonly kind: "ml-export"; readonly name: string; readonly version: string };

/**
 * The HTTP address beside a WebSocket address: `ws` becomes `http` and `wss` becomes `https`, as
 * 2.2.2's `fetchSurreal` turns it (`internal/http.ts:169`). The rest is kept.
 */
export const httpUrlOf = (url: WebSocketUrl): HttpUrl =>
    url.startsWith("wss://") ? `https://${url.slice(6)}` : `http://${url.slice(5)}`;

/**
 * An address whose path does not end `/rpc` gets it appended, as 2.2.2's `parseEndpoint` does
 * (`internal/http.ts:445-456`; ruling 10 on N05): `http://host:8000` and `http://host:8000/` both
 * name `http://host:8000/rpc`, and a mount path is kept.
 */
const withRpc = (at: URL): URL => {
    if (!at.pathname.endsWith("/rpc")) {
        if (!at.pathname.endsWith("/")) at.pathname += "/";
        at.pathname += "rpc";
    }
    return at;
};

/** A WebSocket address with its `/rpc` path, as `withRpc` gives it; the scheme is kept. */
export const webSocketRpcOf = (url: WebSocketUrl): WebSocketUrl => {
    const at = withRpc(new URL(url));
    const rest = at.href.slice(at.protocol.length + 2);
    return url.startsWith("wss://") ? `wss://${rest}` : `ws://${rest}`;
};

/**
 * The URL of an endpoint. The address of a connection names its `/rpc` endpoint; the others sit
 * beside it, as 2.2.2 finds them (`rpc.ts:214-217`, `424-427`, `493-496`, `522-525`): the path
 * with its last four characters cut, and the endpoint's own path added.
 */
export const endpointOf = (url: HttpUrl, endpoint: Endpoint): URL => {
    const at = withRpc(new URL(url));
    if (endpoint.kind === "rpc") return at;
    const base = at.pathname.slice(0, -4);
    switch (endpoint.kind) {
        case "health":
            at.pathname = `${base}/health`;
            break;
        case "import":
            at.pathname = `${base}/import`;
            break;
        case "export":
            at.pathname = `${base}/export`;
            break;
        case "ml-export":
            at.pathname = `${base}/ml/export/${endpoint.name}/${endpoint.version}`;
            break;
    }
    return at;
};

// ---------------------------------------------------------------------------------------------
// Headers and the body of a call
// ---------------------------------------------------------------------------------------------

/** What an HTTP call carries of its session. The server keeps no session for HTTP. */
export interface HttpSession {
    readonly namespace?: Namespace;
    readonly database?: Database;
    /** The token. It is exposed only into the `Authorization` header. */
    readonly token?: AccessToken;
    /** The session's variables, merged under a query's own. */
    readonly variables?: Readonly<Record<string, unknown>>;
}

/**
 * The headers of one call (`internal/http.ts:152-170`, `236-238`): the formats, the namespace and
 * the database the session selected, and its token.
 */
export const headersOf = (formats: Formats, session: HttpSession): Record<string, string> => {
    const headers: Record<string, string> = {
        "Content-Type": formats.contentType,
        Accept: formats.accept,
    };
    if (session.namespace !== undefined && session.namespace !== "") {
        headers["Surreal-NS"] = session.namespace;
    }
    if (session.database !== undefined && session.database !== "") {
        headers["Surreal-DB"] = session.database;
    }
    if (session.token !== undefined) {
        const bearer = Redacted.value(session.token);
        if (bearer !== "") headers.Authorization = `Bearer ${bearer}`;
    }
    return headers;
};

/**
 * The methods HTTP does not send, because the server keeps no session for it: the session's state
 * is carried with each call instead (`http.ts:280-295`). Each answers `undefined` at once. An empty
 * `use`, which asks for the server's default namespace and database, is sent.
 */
export const isLocal = (method: RpcMethod, params: ReadonlyArray<unknown> | undefined): boolean => {
    switch (method) {
        case "use":
            return !(params !== undefined && params[0] === undefined && params[1] === undefined);
        case "let":
        case "unset":
        case "reset":
        case "invalidate":
            return true;
    }
    return false;
};

/** A plain object: the bindings of a call, as the server reads them. */
const bindingsOf = (value: unknown): Readonly<Record<string, unknown>> =>
    typeof value === "object" && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : {};

/**
 * The parameters of a call with the session's variables merged under its own (`http.ts:303-319`):
 * a query is `[text, vars?, options?]`, and its options are carried as they are.
 */
export const paramsOf = (
    method: RpcMethod,
    params: ReadonlyArray<unknown> | undefined,
    session: HttpSession,
): ReadonlyArray<unknown> | undefined => {
    if (method !== "query") return params;
    const [text, vars, options] = params ?? [];
    const merged = { ...session.variables, ...bindingsOf(vars) };
    return options === undefined ? [text, merged] : [text, merged, options];
};

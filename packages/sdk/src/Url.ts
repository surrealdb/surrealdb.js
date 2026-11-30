/**
 * The address type of each transport.
 *
 * A layer takes the address type of its own transport, so an HTTP address given to the WebSocket
 * transport does not compile. An address that is not a literal goes through a guard first.
 *
 * The types check the scheme and nothing else. The guards also reject an address that cannot be
 * read as a URL at all, such as one with no host.
 */

/** The address of a WebSocket transport. */
export type WebSocketUrl = `ws://${string}` | `wss://${string}`;

/** The address of an HTTP transport. */
export type HttpUrl = `http://${string}` | `https://${string}`;

/** The printable characters the URL standard forbids in a host, beside those that end one. */
const forbiddenInHost = new Set(["<", ">", "^", "|"]);

/**
 * The host of the address as written: what follows its `://`, up to the first `/`, `\`, `?` or
 * `#`, after any `user:password@`. With its port, if it has one.
 */
const writtenHost = (url: string): string => {
    const authority = url.slice(url.indexOf("://") + 3).split(/[/\\?#]/, 1)[0] ?? "";
    return authority.slice(authority.lastIndexOf("@") + 1);
};

/**
 * True when the host as written holds a character the URL standard forbids there: a space, a
 * control character, or one of `forbiddenInHost`. Bun's and Node's parsers refuse such a host,
 * and Chromium's accepts it (`ws://not a host`), so the guards check it themselves.
 */
const forbiddenHost = (url: string): boolean => {
    for (const character of writtenHost(url)) {
        const code = character.codePointAt(0) ?? 0;
        if (code <= 0x20 || code === 0x7f || forbiddenInHost.has(character)) return true;
    }
    return false;
};

/** True when the text can be read as a URL, on every runtime. */
const parses = (url: string): boolean => {
    if (forbiddenHost(url)) return false;
    try {
        new URL(url);
        return true;
    } catch {
        return false;
    }
};

/** True when the address begins `ws://` or `wss://` and can be read as a URL. */
export const isWebSocketUrl = (url: string): url is WebSocketUrl =>
    (url.startsWith("ws://") || url.startsWith("wss://")) && parses(url);

/** True when the address begins `http://` or `https://` and can be read as a URL. */
export const isHttpUrl = (url: string): url is HttpUrl =>
    (url.startsWith("http://") || url.startsWith("https://")) && parses(url);

/**
 * The address with `/rpc` at the end of its path, as 2.2.2's `parseEndpoint` makes it
 * (`sdk/src/internal/http.ts`): an address whose path does not end in `/rpc` has it appended, so
 * `ws://host:8000` dials `ws://host:8000/rpc`. Its query and fragment are kept.
 */
const withRpc = (url: string): string => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/rpc")) return url;
    parsed.pathname = `${parsed.pathname.endsWith("/") ? parsed.pathname : `${parsed.pathname}/`}rpc`;
    return parsed.href;
};

/** A WebSocket address with `/rpc` at the end of its path (see `withRpc`). */
export const webSocketEndpoint = (url: WebSocketUrl): WebSocketUrl => {
    const endpoint = withRpc(url);
    return isWebSocketUrl(endpoint) ? endpoint : url;
};

/** An HTTP address with `/rpc` at the end of its path (see `withRpc`). */
export const httpEndpoint = (url: HttpUrl): HttpUrl => {
    const endpoint = withRpc(url);
    return isHttpUrl(endpoint) ? endpoint : url;
};

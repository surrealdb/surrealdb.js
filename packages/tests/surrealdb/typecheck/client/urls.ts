/**
 * Type tests of the address types (decision 34). Nothing here runs.
 */
import { type HttpUrl, isHttpUrl, isWebSocketUrl, type WebSocketUrl } from "@surrealdb/effect";

declare const fromConfiguration: string;
declare const dialWebSocket: (url: WebSocketUrl) => void;
declare const dialHttp: (url: HttpUrl) => void;

// ---- What is allowed.

export const literals: [WebSocketUrl, WebSocketUrl, HttpUrl, HttpUrl] = [
    "ws://127.0.0.1:8000/rpc",
    "wss://db.example.com/rpc",
    "http://127.0.0.1:8000",
    "https://db.example.com",
];

export const narrowed = (): void => {
    if (isWebSocketUrl(fromConfiguration)) dialWebSocket(fromConfiguration);
    if (isHttpUrl(fromConfiguration)) dialHttp(fromConfiguration);
};

// ---- Each transport takes its own kind of address.

// @ts-expect-error an HTTP address is not a WebSocket address
export const httpAsWebSocket: WebSocketUrl = "https://db.example.com";

// @ts-expect-error a WebSocket address is not an HTTP address
export const webSocketAsHttp: HttpUrl = "wss://db.example.com/rpc";

// @ts-expect-error an address without a scheme is neither
export const noScheme: WebSocketUrl = "db.example.com/rpc";

// @ts-expect-error an address that is not a literal goes through a guard first
export const unchecked = (): void => dialWebSocket(fromConfiguration);

export const wrongGuard = (): void => {
    // @ts-expect-error the guard of one transport does not open the other
    if (isHttpUrl(fromConfiguration)) dialWebSocket(fromConfiguration);
};

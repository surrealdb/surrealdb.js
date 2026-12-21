/**
 * Run-time tests of the address guards (decision 34). The types reject a literal of the wrong
 * scheme; the guards are what a string from configuration goes through.
 */
import { describe, expect, test } from "bun:test";
import { isHttpUrl, isWebSocketUrl } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { httpEndpoint, webSocketEndpoint } from "../../../../sdk/src/Url.ts";

describe("decision 34: address guards", () => {
    test("isWebSocketUrl accepts ws and wss, and nothing else", () => {
        expect(isWebSocketUrl("ws://127.0.0.1:8000/rpc")).toBe(true);
        expect(isWebSocketUrl("wss://db.example.com/rpc")).toBe(true);
        for (const url of ["http://x", "https://x", "", "db.example.com", "WSS://x", " ws://x"]) {
            expect(isWebSocketUrl(url)).toBe(false);
        }
    });

    test("isHttpUrl accepts http and https, and nothing else", () => {
        expect(isHttpUrl("http://127.0.0.1:8000")).toBe(true);
        expect(isHttpUrl("https://db.example.com")).toBe(true);
        for (const url of ["ws://x", "wss://x", "", "db.example.com", "HTTPS://x", "mem://"]) {
            expect(isHttpUrl(url)).toBe(false);
        }
    });

    test("an address with the right scheme that cannot be read as a URL is rejected", () => {
        for (const url of ["ws://", "wss://", "ws://not a host", "wss://[", "ws://:8000"]) {
            expect(isWebSocketUrl(url)).toBe(false);
        }
        for (const url of ["http://", "https://", "http://not a host", "https://["]) {
            expect(isHttpUrl(url)).toBe(false);
        }
    });

    test("a host with a space, a control or a forbidden character is rejected, wherever it parses", () => {
        for (const host of ["not a host", "a\tb", "a\u007fb", "a<b", "a>b", "a^b", "a|b"]) {
            for (const scheme of ["ws", "wss"]) {
                expect(isWebSocketUrl(`${scheme}://${host}:8000/rpc`)).toBe(false);
                expect(isWebSocketUrl(`${scheme}://user@${host}`)).toBe(false);
            }
            for (const scheme of ["http", "https"]) {
                expect(isHttpUrl(`${scheme}://${host}`)).toBe(false);
            }
        }
        // What is not the host may hold them, as the URL standard allows.
        expect(isWebSocketUrl("ws://us er:p|w@db.example.com:8000/rpc")).toBe(true);
        expect(isHttpUrl("http://db.example.com/a b?c=d e#f g")).toBe(true);
        expect(isWebSocketUrl("ws://[::1]:8000/rpc")).toBe(true);
    });

    test("a guard never throws", () => {
        for (const url of ["\u0000", "ws://\u0000", "http://%", "wss://a b"]) {
            expect(() => isWebSocketUrl(url)).not.toThrow();
            expect(() => isHttpUrl(url)).not.toThrow();
        }
    });
});

describe("N05: an address without /rpc dials /rpc, as 2.2.2's parseEndpoint", () => {
    test("each endpoint has /rpc at the end of its path, and keeps its query", () => {
        expect(webSocketEndpoint("ws://127.0.0.1:8000")).toBe("ws://127.0.0.1:8000/rpc");
        expect(webSocketEndpoint("wss://db.example.com/base/")).toBe(
            "wss://db.example.com/base/rpc",
        );
        expect(webSocketEndpoint("ws://127.0.0.1:8000/rpc")).toBe("ws://127.0.0.1:8000/rpc");
        expect(httpEndpoint("http://127.0.0.1:8000")).toBe("http://127.0.0.1:8000/rpc");
        expect(httpEndpoint("https://db.example.com/x?y=1")).toBe(
            "https://db.example.com/x/rpc?y=1",
        );
    });

    test("layerHttp given an address without /rpc posts to /rpc", async () => {
        const asked: Array<string> = [];
        const fetch = (input: string | URL | Request) => {
            asked.push(input instanceof Request ? input.url : String(input));
            return Promise.reject(new Error("refused"));
        };
        const layer = Surreal.layerHttp("http://127.0.0.1:1", { transport: { fetch } });
        await Effect.runPromiseExit(Effect.provide(Effect.void, layer));
        expect(asked.length).toBeGreaterThan(0);
        for (const url of asked) expect(new URL(url).pathname).toBe("/rpc");
    });
});

import { describe, expect, test } from "bun:test";
import { fastParseJwt, tokenExpiry } from "../../../../sdk/src/internal/tokens";

const EXPIRY = 1796270012;

/** Build an unsigned JWT the way servers do, with base64url segments and no padding */
function createBase64UrlJwt(claims: Record<string, unknown>): string {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

    return `${encode({ alg: "HS512", typ: "JWT" })}.${encode(claims)}.signature`;
}

describe("fastParseJwt", () => {
    test("reads a payload with base64url characters", () => {
        const claims = { exp: EXPIRY, ID: "user:`name1-7162~?>@ex.com`" };
        const token = createBase64UrlJwt(claims);

        expect(token.split(".")[1]).toMatch(/[-_]/);
        expect(fastParseJwt(token)).toEqual(claims);
        expect(tokenExpiry(token)).toBe(EXPIRY);
    });

    test("reads non-ASCII claims as UTF-8", () => {
        const claims = { exp: EXPIRY, ID: "user:`näme`" };

        expect(fastParseJwt(createBase64UrlJwt(claims))).toEqual(claims);
    });

    test("returns null for a token which is not a JWT", () => {
        expect(fastParseJwt("opaque")).toBeNull();
        expect(fastParseJwt("a.%.c")).toBeNull();
    });
});

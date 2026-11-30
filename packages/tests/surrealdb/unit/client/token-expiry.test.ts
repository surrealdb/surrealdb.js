/**
 * The port of the pure cases of 2.2.2's `unit/auth/request-credentials.test.ts`: when a token is
 * renewed, `renewalDelay`, and the expiry read from a JWT, `tokenExpiry`, which is `expiryOf`.
 * The rest of that file, the cache of a resolver asked per request, has no 3.0 form (its row).
 */
import { describe, expect, test } from "bun:test";
import * as Redacted from "effect/Redacted";
import fc from "fast-check";
import { AccessToken } from "../../../../sdk/src/Brand.ts";
import { expiryOf, renewalDelay } from "../../../../sdk/src/internal/tokens.ts";

/** A JWT with this payload, unsigned, as 2.2.2's `createJwt` makes it. */
const jwt = (payload: Record<string, unknown>): AccessToken => {
    const part = (value: unknown) =>
        btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    return AccessToken(Redacted.make(`${part({ alg: "none" })}.${part(payload)}.signature`));
};

describe("renewalDelay", () => {
    test("renews a margin before expiry", () => {
        expect(renewalDelay(3600, 60)).toBe(3540);
    });

    test("skips the margin for credentials which do not outlive it", () => {
        expect(renewalDelay(30, 60)).toBe(30);
        expect(renewalDelay(60, 60)).toBe(60);
    });

    test("never renews before the margin has passed", () => {
        expect(renewalDelay(100, 60)).toBe(60);
    });

    test("never later than the expiry, and never before the margin has passed", () => {
        fc.assert(
            fc.property(fc.nat(10_000_000), fc.nat(100_000), (remaining, margin) => {
                const delay = renewalDelay(remaining, margin);
                expect(delay).toBeLessThanOrEqual(remaining);
                expect(delay).toBeGreaterThanOrEqual(Math.min(remaining, margin));
            }),
        );
    });
});

describe("tokenExpiry, which is expiryOf", () => {
    test("reads the exp claim of a JWT", () => {
        expect(expiryOf(jwt({ exp: 123 }))).toBe(123);
    });

    test("is undefined for tokens without a usable expiry", () => {
        expect(expiryOf(AccessToken(Redacted.make("opaque")))).toBeUndefined();
        expect(expiryOf(jwt({ id: "no-exp" }))).toBeUndefined();
        expect(expiryOf(jwt({ exp: "soon" }))).toBeUndefined();
    });
});

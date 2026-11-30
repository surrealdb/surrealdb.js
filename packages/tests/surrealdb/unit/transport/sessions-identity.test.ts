/**
 * Replacing a session's access identity drops the refresh token of the identity it replaced: a
 * restore authenticates as the new identity, and a refresh or a revoke never pairs the new
 * access token with the old refresh token.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Redacted from "effect/Redacted";
import { copyThrough, makeLedger } from "../../../../sdk/src/internal/sessions.ts";

const jwt = (subject: string): string => {
    const part = (value: unknown) =>
        btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    return `${part({ alg: "none" })}.${part({ exp: 4102444800, ID: subject })}.signature`;
};

describe("authenticate as B after a sign-in as A", () => {
    test("drops A's refresh token: the restore uses B's token and spends nothing of A's", () => {
        const ledger = makeLedger(copyThrough(new CborCodec({})));
        ledger.observe(
            { method: "signin", params: [{ user: "a" }] },
            { kind: "answered", value: { access: jwt("a"), refresh: "refresh-of-a" } },
        );
        ledger.observe(
            { method: "authenticate", params: [jwt("b")] },
            { kind: "answered", value: null },
        );
        const plan = ledger.plan(undefined, Date.UTC(2026, 10, 29));
        expect(plan?.auth.token === undefined ? undefined : Redacted.value(plan.auth.token)).toBe(
            jwt("b"),
        );
        expect(plan?.auth.refresh).toBe(false);
        expect(ledger.spend(undefined)).toBeUndefined();
    });

    test("a refused authenticate keeps A's pair", () => {
        const ledger = makeLedger(copyThrough(new CborCodec({})));
        ledger.observe(
            { method: "signin", params: [{ user: "a" }] },
            { kind: "answered", value: { access: jwt("a"), refresh: "refresh-of-a" } },
        );
        ledger.observe({ method: "authenticate", params: [jwt("b")] }, { kind: "refused" });
        const spent = ledger.spend(undefined);
        expect(spent === undefined ? undefined : Redacted.value(spent.refresh)).toBe(
            "refresh-of-a",
        );
        expect(spent === undefined ? undefined : Redacted.value(spent.access)).toBe(jwt("a"));
    });
});

/**
 * The session ledger of a transport (decision 24): what it learns from the calls it carries, and
 * what a restore does with it. Pure code, so its rules are property tests where they are rules
 * over any sequence of calls.
 *
 * The types already prove that a restore's own calls are only `attach`, `use` and `let`, so a
 * sign-in's credentials are never sent again, and that a `refresh` is sent only with what `spend`
 * took out (`typecheck/transport/sessions.ts`). What stays for a test is that `spend` gives each
 * refresh token once, whatever the calls and their outcomes.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec, RecordId } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import fc from "fast-check";
import type { SessionId } from "../../../../sdk/src/Brand.ts";
import { AccessToken, RefreshToken } from "../../../../sdk/src/Brand.ts";
import {
    copyThrough,
    type Delivered,
    makeLedger,
    refreshParams,
    tokensOf,
} from "../../../../sdk/src/internal/sessions.ts";
import { stillValid, topLevelNumber } from "../../../../sdk/src/internal/tokens.ts";

/** The copy a transport gives its ledger: a round trip through its codec. */
const copy = copyThrough(new CborCodec({}));

/** A JWT whose only claim that matters is its expiry, in seconds since the epoch. */
const jwt = (exp: number): string => {
    const part = (value: unknown) =>
        btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    return `${part({ alg: "none" })}.${part({ exp })}.signature`;
};

const now = Date.UTC(2026, 10, 29);
const inAnHour = Math.floor(now / 1000) + 3600;

// type assertion: a session's id is sealed, and a test makes one up to name a session.
const session = "0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f70" as SessionId;

const answered = (value: unknown): Delivered => ({ kind: "answered", value });

describe("what the ledger learns from the calls it carries", () => {
    test("a session's selection, variables and tokens, as an HTTP call carries them", () => {
        const ledger = makeLedger(copy);
        ledger.observe({ method: "use", params: ["ns", "db"] }, answered(null));
        ledger.observe({ method: "let", params: ["a", 1] }, answered(null));
        ledger.observe({ method: "let", params: ["b", 2] }, answered(null));
        ledger.observe({ method: "unset", params: ["a"] }, answered(null));
        ledger.observe({ method: "signin", params: [{}] }, answered({ access: "t", refresh: "r" }));
        const view = ledger.view(undefined);
        expect(String(view?.namespace)).toBe("ns");
        expect(String(view?.database)).toBe("db");
        expect(view?.variables).toEqual({ b: 2 });
        expect(view?.access === undefined ? undefined : Redacted.value(view.access)).toBe("t");
    });

    test("a call the server refused changes nothing; one whose outcome is unknown is taken as applied", () => {
        const ledger = makeLedger(copy);
        ledger.observe({ method: "use", params: ["ns", "db"] }, { kind: "refused" });
        expect(ledger.view(undefined)?.namespace).toBeUndefined();
        ledger.observe({ method: "use", params: ["ns", "db"] }, { kind: "unknown" });
        expect(String(ledger.view(undefined)?.namespace)).toBe("ns");
    });

    test("a server of 3.x says what `use` selected, and that is what is kept", () => {
        const ledger = makeLedger(copy);
        ledger.observe(
            { method: "use", params: [undefined, undefined] },
            answered({ namespace: "main", database: "main" }),
        );
        expect(String(ledger.view(undefined)?.database)).toBe("main");
        ledger.observe({ method: "use", params: [null, null] }, answered(null));
        expect(ledger.view(undefined)?.namespace).toBeUndefined();
    });

    // The client's rule of `unit/client/unknown-signin.test.ts`, now the ledger's (N03): the
    // session may be someone else, so neither the earlier tokens nor the provider are kept.
    test("a sign-in whose outcome is unknown leaves the session no identity and no provider", () => {
        const ledger = makeLedger(copy);
        const provider = Effect.succeed({ username: "root", password: Redacted.make("root") });
        ledger.observe({ method: "signin", params: [{}] }, answered({ access: "a", refresh: "r" }));
        ledger.provide(undefined, provider);
        ledger.observe({ method: "signin", params: [{}] }, { kind: "unknown" });
        expect(ledger.view(undefined)).toMatchObject({
            access: undefined,
            refresh: undefined,
            own: true,
            provider: undefined,
        });
    });

    test("a session is known once attached, and forgotten once detached", () => {
        const ledger = makeLedger(copy);
        ledger.observe({ method: "use", params: ["ns", "db"], session }, answered(null));
        expect(ledger.view(session)).toBeUndefined();
        ledger.observe({ method: "attach", session }, answered(null));
        ledger.observe({ method: "use", params: ["ns", "db"], session }, answered(null));
        expect(ledger.sessions()).toEqual([undefined, session]);
        ledger.observe({ method: "detach", session }, answered(null));
        expect(ledger.sessions()).toEqual([undefined]);
    });

    test("the tokens of a 2.x answer, text, and of a later one, a pair", () => {
        const text = tokensOf("a");
        expect(text === undefined ? undefined : Redacted.value(text.access)).toBe("a");
        expect(text?.refresh).toBeUndefined();
        const pair = tokensOf({ access: "a", refresh: "r" });
        expect(pair?.refresh === undefined ? undefined : Redacted.value(pair.refresh)).toBe("r");
        expect(tokensOf(42)).toBeUndefined();
    });
});

describe("reading a token's expiry without JSON.parse", () => {
    test("property: the scanner finds the top-level number, and no decoy inside a string or a nested value", () => {
        const decoy = fc.oneof(
            fc.record({ exp: fc.integer() }),
            fc.array(fc.record({ exp: fc.integer() }), { maxLength: 2 }),
            fc.constant('"exp": 1'),
            fc.string(),
            fc.integer(),
        );
        fc.assert(
            fc.property(
                fc.dictionary(
                    fc.string().filter((name) => name !== "exp"),
                    decoy,
                    { maxKeys: 5 },
                ),
                fc.option(
                    fc.oneof(fc.integer(), fc.double({ noNaN: true, noDefaultInfinity: true })),
                    {
                        nil: undefined,
                    },
                ),
                fc.boolean(),
                (others, exp, spaced) => {
                    const claims = exp === undefined ? others : { ...others, exp };
                    const text = JSON.stringify(claims, undefined, spaced ? 2 : undefined);
                    const read = topLevelNumber(text, "exp");
                    if (exp === undefined) expect(read).toBeUndefined();
                    else expect(read).toBe(Number(JSON.stringify(exp)));
                },
            ),
            { numRuns: 500 },
        );
    });

    test("the defect of 2.x: a payload whose base64url holds `-` or `_` is read, so its token is reused", () => {
        // `?>` encodes to `/` and `+` in base64, which base64url writes `_` and `-`. 2.2.2 gave
        // the payload to `atob` as it was, which throws on them, so the token was never reused.
        const body = btoa(JSON.stringify({ exp: inAnHour, x: "???>>>" }))
            .replaceAll("+", "-")
            .replaceAll("/", "_")
            .replaceAll("=", "");
        expect(body).toMatch(/[-_]/);
        const token = AccessToken(Redacted.make(`e30.${body}.signature`));
        expect(stillValid(token, now)).toBe(true);
    });

    test("a value of another kind, or text that is not an object, has no expiry", () => {
        expect(topLevelNumber('{"exp":"soon"}', "exp")).toBeUndefined();
        expect(topLevelNumber('[{"exp":1}]', "exp")).toBeUndefined();
        expect(topLevelNumber('{"a":{"exp":1},"exp":2}', "exp")).toBe(2);
        expect(topLevelNumber('{"a":"\\"exp\\":1"}', "exp")).toBeUndefined();
    });
});

describe("what a restore does (decision 24)", () => {
    test("an attached session is attached, then selects, then sets, in that order", () => {
        const ledger = makeLedger(copy);
        ledger.observe({ method: "attach", session }, answered(null));
        ledger.observe({ method: "use", params: ["ns", "db"], session }, answered(null));
        ledger.observe({ method: "let", params: ["x", 1], session }, answered(null));
        expect(ledger.plan(session, now)?.calls).toEqual([
            { method: "attach", session },
            { method: "use", params: ["ns", "db"], session },
            { method: "let", params: ["x", 1], session },
        ]);
        expect(ledger.plan(undefined, now)?.calls).toEqual([]);
    });

    test("an access token is offered while it is valid, and not within its margin or once expired", () => {
        const token = (text: string) => AccessToken(Redacted.make(text));
        expect(stillValid(token(jwt(inAnHour)), now)).toBe(true);
        expect(stillValid(token(jwt(Math.floor(now / 1000) + 30)), now)).toBe(false);
        expect(stillValid(token(jwt(Math.floor(now / 1000) - 1)), now)).toBe(false);
        // An opaque token cannot be read, so it is not offered: the next way is tried.
        expect(stillValid(token("opaque"), now)).toBe(false);
        const ledger = makeLedger(copy);
        ledger.observe(
            { method: "signin", params: [{}] },
            answered({ access: jwt(inAnHour), refresh: "r" }),
        );
        const fresh = ledger.plan(undefined, now)?.auth;
        expect(fresh?.token).toBeDefined();
        expect(fresh?.refresh).toBe(true);
        const later = ledger.plan(undefined, now + 2 * 3600 * 1000)?.auth;
        expect(later?.token).toBeUndefined();
        expect(later?.refresh).toBe(true);
    });

    test("a refresh token is taken out when it is spent, so a second spend finds none", () => {
        const ledger = makeLedger(copy);
        ledger.observe({ method: "signin", params: [{}] }, answered({ access: "a", refresh: "r" }));
        const spent = ledger.spend(undefined);
        expect(spent === undefined ? undefined : refreshParams(spent)).toEqual({
            access: "a",
            refresh: "r",
        });
        expect(ledger.spend(undefined)).toBeUndefined();
        expect(ledger.plan(undefined, now)?.auth.refresh).toBe(false);
    });

    test("a refresh the caller sent and whose outcome is unknown spends its token", () => {
        const ledger = makeLedger(copy);
        ledger.observe({ method: "signin", params: [{}] }, answered({ access: "a", refresh: "r" }));
        ledger.observe({ method: "refresh", params: [{}] }, { kind: "unknown" });
        expect(ledger.spend(undefined)).toBeUndefined();
    });

    test("property: whatever the calls and their outcomes, no refresh token is given twice", () => {
        type Op =
            | { readonly kind: "issue" }
            | { readonly kind: "spend" }
            | { readonly kind: "refresh"; readonly delivered: Delivered["kind"] }
            | { readonly kind: "restored" }
            | { readonly kind: "invalidate" }
            | { readonly kind: "unauthenticated" };
        const op: fc.Arbitrary<Op> = fc.oneof(
            fc.constant({ kind: "issue" } as const),
            fc.constant({ kind: "spend" } as const),
            fc
                .constantFrom("answered", "refused", "unknown")
                .map((delivered) => ({ kind: "refresh", delivered }) as const),
            fc.constant({ kind: "restored" } as const),
            fc.constant({ kind: "invalidate" } as const),
            fc.constant({ kind: "unauthenticated" } as const),
        );
        fc.assert(
            fc.property(fc.array(op, { maxLength: 60 }), (ops) => {
                const ledger = makeLedger(copy);
                let issued = 0;
                const fresh = () => {
                    issued += 1;
                    return { access: `a${issued}`, refresh: `r${issued}` };
                };
                /** Every refresh token that left the ledger, or may have, through a call. */
                const gone = new Set<string>();
                let held: string | undefined;
                for (const step of ops) {
                    switch (step.kind) {
                        case "issue": {
                            const tokens = fresh();
                            ledger.observe({ method: "signin", params: [{}] }, answered(tokens));
                            held = tokens.refresh;
                            break;
                        }
                        case "spend": {
                            const spent = ledger.spend(undefined);
                            if (spent === undefined) break;
                            const token = Redacted.value(spent.refresh);
                            expect(gone.has(token)).toBe(false);
                            expect(token === held).toBe(true);
                            gone.add(token);
                            held = undefined;
                            break;
                        }
                        case "refresh": {
                            const tokens = fresh();
                            const delivered: Delivered =
                                step.delivered === "answered"
                                    ? answered(tokens)
                                    : { kind: step.delivered };
                            ledger.observe({ method: "refresh", params: [{}] }, delivered);
                            if (step.delivered === "refused") break;
                            if (held !== undefined) gone.add(held);
                            held = step.delivered === "answered" ? tokens.refresh : undefined;
                            break;
                        }
                        case "restored": {
                            const tokens = fresh();
                            ledger.authenticated(undefined, {
                                access: AccessToken(Redacted.make(tokens.access)),
                                refresh: RefreshToken(Redacted.make(tokens.refresh)),
                            });
                            held = tokens.refresh;
                            break;
                        }
                        case "invalidate":
                            ledger.observe({ method: "invalidate" }, answered(null));
                            held = undefined;
                            break;
                        case "unauthenticated":
                            ledger.unauthenticated(undefined);
                            held = undefined;
                            break;
                    }
                    expect(ledger.plan(undefined, now)?.auth.refresh).toBe(held !== undefined);
                }
            }),
            { numRuns: 300 },
        );
    });

    test("property (F02): after the caller's own sign-in no plan holds the provider, until it is handed over again", () => {
        type Op =
            | { readonly kind: "provide" }
            | { readonly kind: "remove" }
            | {
                  readonly kind: "caller";
                  readonly method: "signin" | "signup" | "authenticate" | "refresh";
                  readonly delivered: Delivered["kind"];
              }
            | { readonly kind: "other"; readonly method: "invalidate" | "reset" | "use" | "let" };
        const op: fc.Arbitrary<Op> = fc.oneof(
            fc.constant({ kind: "provide" } as const),
            fc.constant({ kind: "remove" } as const),
            fc.record({
                kind: fc.constant("caller" as const),
                method: fc.constantFrom(
                    "signin" as const,
                    "signup" as const,
                    "authenticate" as const,
                    "refresh" as const,
                ),
                delivered: fc.constantFrom(
                    "answered" as const,
                    "refused" as const,
                    "unknown" as const,
                ),
            }),
            fc.record({
                kind: fc.constant("other" as const),
                method: fc.constantFrom(
                    "invalidate" as const,
                    "reset" as const,
                    "use" as const,
                    "let" as const,
                ),
            }),
        );
        const provider = Effect.succeed({ username: "root", password: Redacted.make("secret") });
        fc.assert(
            fc.property(fc.array(op, { maxLength: 40 }), (ops) => {
                const ledger = makeLedger(copy);
                /** The model: the provider handed over, and whether the caller took over since. */
                let held = false;
                let own = false;
                for (const step of ops) {
                    switch (step.kind) {
                        case "provide":
                            ledger.provide(undefined, provider);
                            held = true;
                            own = false;
                            break;
                        case "remove":
                            ledger.provide(undefined, undefined);
                            held = false;
                            own = false;
                            break;
                        case "caller": {
                            const delivered: Delivered =
                                step.delivered === "answered"
                                    ? answered({ access: "a", refresh: "r" })
                                    : { kind: step.delivered };
                            ledger.observe(
                                {
                                    method: step.method,
                                    params: [step.method === "authenticate" ? "a" : {}],
                                },
                                delivered,
                            );
                            if (step.delivered !== "refused") own = true;
                            break;
                        }
                        case "other":
                            ledger.observe(
                                { method: step.method, params: ["x", 1] },
                                answered(null),
                            );
                            break;
                    }
                    const expected = held && !own ? provider : undefined;
                    expect(ledger.plan(undefined, now)?.auth.credentials).toBe(expected);
                    expect(ledger.providerOf(undefined)).toBe(expected);
                }
            }),
            { numRuns: 500 },
        );
    });
});

/**
 * N16, the ledger's half: a variable is kept as the wire carried it. A later change of the
 * caller's object, or of a value read back from the view, does not change what a restore sends.
 */
describe("N16: the ledger keeps its own copy of a variable", () => {
    test("the caller's object changed after the let does not reach the restore's let", () => {
        const ledger = makeLedger(copy);
        const reading = { n: 1, at: new RecordId("person", "one") };
        ledger.observe({ method: "let", params: ["reading", reading] }, { kind: "unknown" });
        reading.n = 3;
        const read = ledger.view(undefined)?.variables.reading;
        if (typeof read === "object" && read !== null) Reflect.set(read, "n", 4);
        const let_ = ledger.plan(undefined, 0)?.calls.find((call) => call.method === "let");
        expect(let_?.params?.[1]).toEqual({ n: 1, at: new RecordId("person", "one") });
        // The value classes are kept.
        const kept = let_?.params?.[1];
        expect(
            typeof kept === "object" && kept !== null ? Reflect.get(kept, "at") : undefined,
        ).toBeInstanceOf(RecordId);
        // Two reads are not the same object.
        expect(ledger.view(undefined)?.variables.reading).not.toBe(
            ledger.view(undefined)?.variables.reading,
        );
    });
});

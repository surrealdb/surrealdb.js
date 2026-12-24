/**
 * 2.2.2's renewal before expiry, `expiryMargin` and `invalidateOnExpiry` (`controller/index.ts`
 * of 2.2.2, `:1040-1200`): `margin` before a session's access token expires, the client
 * authenticates it again with its provider, else its refresh token, else invalidates it.
 * Behaviour over time, so a run-time test over a scripted transport under the test clock.
 */
import { describe, expect, test } from "bun:test";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { AccessToken, type SessionId } from "../../../../sdk/src/Brand.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { SurrealAuthResolverError, SurrealUsageError } from "../../../../sdk/src/errors.ts";
import { type Renewable, renewing } from "../../../../sdk/src/internal/renewal.ts";
import { Auth } from "../../../../sdk/src/Session.ts";
import { type LayerConfig, Surreal } from "../../../../sdk/src/Surreal.ts";
import {
    type Call,
    type SessionView,
    SurrealTransport,
} from "../../../../sdk/src/transport/Transport.ts";
import { run, settle } from "../transport/clock.ts";
import { scripted } from "./scripted.ts";

/** A JWT whose expiry is `exp` seconds after the test clock's start. */
const jwt = (exp: number, n = 0): string => {
    const part = (value: unknown) =>
        btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    return `${part({ alg: "none" })}.${part({ exp, n })}.signature`;
};

const root = { username: "root", password: Redacted.make("secret") };

/**
 * A server whose every sign-in and refresh gives a token that expires `life` seconds after the
 * time of the call, numbered by the call.
 */
const server = (life: number, refresh: string | undefined) => {
    let issued = 0;
    const timed: Array<{ readonly method: string; readonly at: number }> = [];
    const script = scripted((call: Call) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
            timed.push({ method: call.method, at: Math.floor(now / 1000) });
            if (call.method !== "signin" && call.method !== "refresh") return null;
            issued += 1;
            return {
                access: jwt(Math.floor(now / 1000) + life, issued),
                refresh: refresh === undefined ? null : `${refresh}-${String(issued)}`,
            };
        }),
    );
    return { ...script, timed };
};

const methods = (calls: ReadonlyArray<Call>) =>
    calls.map((call) => call.method).filter((method) => method !== "use" && method !== "let");

const over = <A, E>(
    script: ReturnType<typeof scripted>,
    config: LayerConfig,
    program: (db: Surreal["Service"]) => Effect.Effect<A, E>,
) =>
    run(
        Effect.provide(
            Effect.flatMap(Surreal, program),
            Surreal.layer(config).pipe(
                Layer.provide(Layer.succeed(SurrealTransport, script.transport)),
            ),
        ),
    );

const other = "00000000-0000-4000-8000-0000000000b1" as SessionId; // type assertion: a scripted engine's session

/** Sessions on the scripted transport, attached through it so that its ledger knows them. */
const sessionsOf = (script: ReturnType<typeof scripted>): Capability.Sessions["Service"] => ({
    capability: "sessions",
    connection: script.transport.connection,
    attach: Effect.as(
        Effect.orDie(script.transport.request({ method: "attach", params: [], session: other })),
        other,
    ),
    detach: () => Effect.void,
});

const tick = (seconds: number) =>
    Effect.andThen(TestClock.adjust(Duration.seconds(seconds)), settle);

describe("renewal before expiry: expiryMargin and invalidateOnExpiry", () => {
    test("a provider session signs in with its provider again, margin before the token expires", async () => {
        const script = server(120, undefined);
        const seen = await over(script, { auth: Auth.provider(Effect.succeed(root)) }, () =>
            Effect.gen(function* () {
                yield* settle;
                const first = methods(script.calls);
                yield* tick(59);
                const before = methods(script.calls);
                yield* tick(1);
                const renewed = methods(script.calls);
                // The renewed session is still the provider's: the next renewal is its again.
                yield* tick(60);
                return { first, before, renewed, again: methods(script.calls) };
            }),
        );
        expect(seen.first).toEqual(["signin"]);
        expect(seen.before).toEqual(["signin"]);
        expect(seen.renewed).toEqual(["signin", "signin"]);
        expect(seen.again).toEqual(["signin", "signin", "signin"]);
    });

    test("the caller's own sign-in is renewed with its refresh token", async () => {
        const script = server(120, "refresh");
        const seen = await over(script, {}, (db) =>
            Effect.gen(function* () {
                yield* db.signin(root);
                yield* tick(60);
                const refreshed = script.calls.filter((call) => call.method === "refresh");
                const token = yield* db.accessToken;
                return {
                    methods: methods(script.calls),
                    params: refreshed.map((call) => call.params),
                    token: token === undefined ? undefined : Redacted.value(token),
                };
            }),
        );
        expect(seen.methods).toEqual(["signin", "refresh"]);
        expect(seen.params).toEqual([[{ access: jwt(120, 1), refresh: "refresh-1" }]]);
        expect(seen.token).toBe(jwt(180, 2));
    });

    test("a session with no provider and no refresh token is invalidated, as 2.2.2's was", async () => {
        const script = server(120, undefined);
        const seen = await over(script, {}, (db) =>
            Effect.gen(function* () {
                yield* db.signin(root);
                yield* tick(59);
                const before = methods(script.calls);
                yield* tick(1);
                return { before, after: methods(script.calls), token: yield* db.accessToken };
            }),
        );
        expect(seen.before).toEqual(["signin"]);
        expect(seen.after).toEqual(["signin", "invalidate"]);
        expect(seen.token).toBeUndefined();
    });

    test("invalidateOnExpiry invalidates a provider session rather than sign it in again", async () => {
        const script = server(120, "refresh");
        const seen = await over(
            script,
            { auth: Auth.provider(Effect.succeed(root)), invalidateOnExpiry: true },
            (db) =>
                Effect.gen(function* () {
                    yield* tick(60);
                    return { methods: methods(script.calls), token: yield* db.accessToken };
                }),
        );
        expect(seen.methods).toEqual(["signin", "invalidate"]);
        expect(seen.token).toBeUndefined();
    });

    test("expiryMargin moves the renewal: ten seconds before a token of two minutes expires", async () => {
        const script = server(120, undefined);
        const seen = await over(
            script,
            { auth: Auth.provider(Effect.succeed(root)), expiryMargin: "10 seconds" },
            () =>
                Effect.gen(function* () {
                    yield* tick(109);
                    const before = methods(script.calls);
                    yield* tick(1);
                    return { before, after: methods(script.calls) };
                }),
        );
        expect(seen.before).toEqual(["signin"]);
        expect(seen.after).toEqual(["signin", "signin"]);
    });

    test("a token with no expiry is not renewed", async () => {
        const script = scripted((call: Call) =>
            Effect.succeed(call.method === "signin" ? { access: "opaque", refresh: null } : null),
        );
        const seen = await over(script, { auth: Auth.provider(Effect.succeed(root)) }, () =>
            Effect.andThen(
                tick(24 * 3600),
                Effect.sync(() => methods(script.calls)),
            ),
        );
        expect(seen).toEqual(["signin"]);
    });

    test("a new session is renewed by its own provider", async () => {
        const script = server(120, undefined);
        const seen = await over(script, {}, (db) =>
            Effect.scoped(
                Effect.gen(function* () {
                    yield* db.newSession({ auth: Auth.provider(Effect.succeed(root)) });
                    yield* tick(60);
                    return script.calls
                        .filter((call) => call.method === "signin")
                        .map((call) => call.session === other);
                }),
            ).pipe(Effect.provide(Layer.succeed(Capability.Sessions, sessionsOf(script)))),
        );
        expect(seen).toEqual([true, true]);
    });
});

/**
 * A provider that is asked at each attempt, and records when. It gives the root's credentials
 * when `succeeds` says so for the attempt, counted from 1, and otherwise fails, after `hold`.
 */
const asking = (succeeds: (attempt: number) => boolean, hold = 0) => {
    const at: Array<number> = [];
    const provider = Effect.gen(function* () {
        at.push(Math.floor((yield* Clock.currentTimeMillis) / 1000));
        const attempt = at.length;
        if (hold > 0 && attempt > 1) yield* Effect.sleep(Duration.seconds(hold));
        if (succeeds(attempt)) return root;
        return yield* new SurrealAuthResolverError({ cause: `attempt ${String(attempt)}` });
    });
    return { at, provider };
};

/** When each call of `method` was made, in seconds of the test clock. */
const timed = (script: ReturnType<typeof server>, method: string) =>
    script.timed.filter((each) => each.method === method).map((each) => each.at);

describe("a renewal which fails (2.x unit/auth/renewal-authentication.test.ts)", () => {
    test("is tried again, and recovers on the second attempt", async () => {
        const script = server(120, undefined);
        const asked = asking((attempt) => attempt !== 2);
        await over(script, { auth: Auth.provider(asked.provider) }, () => tick(61));
        expect(asked.at).toEqual([0, 60, 61]);
        expect(timed(script, "signin")).toEqual([0, 61]);
        expect(timed(script, "invalidate")).toEqual([]);
    });

    test("is tried again with a longer delay each time, and recovers when the provider does", async () => {
        const script = server(120, undefined);
        const asked = asking((attempt) => attempt === 1 || attempt === 5);
        await over(script, { auth: Auth.provider(asked.provider) }, () => tick(67));
        expect(asked.at).toEqual([0, 60, 61, 63, 67]);
        expect(timed(script, "signin")).toEqual([0, 67]);
    });

    test("is tried until the token expires, and the session is invalidated exactly then", async () => {
        const script = server(120, undefined);
        const asked = asking((attempt) => attempt === 1);
        const token = await over(script, { auth: Auth.provider(asked.provider) }, (db) =>
            Effect.andThen(
                tick(119),
                Effect.sync(() => timed(script, "invalidate")),
            ).pipe(
                Effect.flatMap((before) =>
                    Effect.map(Effect.andThen(tick(1), db.accessToken), (after) => ({
                        before,
                        after,
                    })),
                ),
            ),
        );
        expect(asked.at).toEqual([0, 60, 61, 63, 67, 75, 91]);
        expect(token.before).toEqual([]);
        expect(timed(script, "invalidate")).toEqual([120]);
        expect(token.after).toBeUndefined();
    });

    test("is not tried again when the token has expired by the time the attempt fails", async () => {
        const script = server(120, undefined);
        // The renewal's attempt at 60 seconds fails only at 130, after the token expired.
        const asked = asking((attempt) => attempt === 1, 70);
        await over(script, { auth: Auth.provider(asked.provider) }, () => tick(200));
        expect(asked.at).toEqual([0, 60]);
        expect(timed(script, "invalidate")).toEqual([130]);
    });

    test("is tried again from a clean slate for the next token", async () => {
        const script = server(120, undefined);
        const asked = asking((attempt) => attempt !== 2 && attempt !== 4);
        await over(script, { auth: Auth.provider(asked.provider) }, () => tick(122));
        // Recovered at 61, whose token is renewed at 121, and tried again one second after.
        expect(asked.at).toEqual([0, 60, 61, 121, 122]);
        expect(timed(script, "signin")).toEqual([0, 61, 122]);
    });

    test("is cancelled when the user signs in again meanwhile", async () => {
        const script = server(3600, undefined);
        const asked = asking((attempt) => attempt === 1);
        // A token of two minutes from the provider, then the caller's own of an hour.
        const short = server(120, undefined);
        const both = scripted((call: Call) =>
            (call.method === "signin" && short.calls.length === 0
                ? short
                : script
            ).transport.request(call),
        );
        await over(both, { auth: Auth.provider(asked.provider) }, (db) =>
            Effect.gen(function* () {
                yield* tick(60);
                yield* db.signin(root);
                yield* tick(600);
            }),
        );
        expect(asked.at).toEqual([0, 60]);
        expect(both.calls.map((call) => call.method)).toEqual(["signin", "signin"]);
    });

    test("is not sent when the user signs in while the provider is answering", async () => {
        const script = server(120, undefined);
        // The provider's second answer takes ten seconds; the caller signs in five seconds in.
        const asked = asking(() => true, 10);
        const held = await over(script, { auth: Auth.provider(asked.provider) }, (db) =>
            Effect.gen(function* () {
                yield* tick(65);
                const own = yield* db.signin(root);
                yield* tick(10);
                return { own: own.access, now: yield* db.accessToken };
            }),
        );
        expect(asked.at).toEqual([0, 60]);
        expect(methods(script.calls)).toEqual(["signin", "signin"]);
        expect(held.now === undefined ? undefined : Redacted.value(held.now)).toBe(
            Redacted.value(held.own),
        );
    });

    test("is cancelled when the session is invalidated", async () => {
        const script = server(120, undefined);
        const asked = asking((attempt) => attempt === 1);
        await over(script, { auth: Auth.provider(asked.provider) }, (db) =>
            Effect.gen(function* () {
                yield* tick(60);
                yield* db.invalidate;
                yield* tick(600);
            }),
        );
        expect(asked.at).toEqual([0, 60]);
        expect(timed(script, "invalidate")).toEqual([60]);
    });

    test("is cancelled when the session which was being renewed is closed", async () => {
        const script = server(120, undefined);
        const asked = asking((attempt) => attempt === 1);
        await over(script, {}, (db) =>
            Effect.gen(function* () {
                yield* Effect.scoped(
                    Effect.andThen(
                        db.newSession({ auth: Auth.provider(asked.provider) }),
                        tick(61),
                    ),
                );
                yield* tick(600);
            }).pipe(Effect.provide(Layer.succeed(Capability.Sessions, sessionsOf(script)))),
        );
        expect(asked.at).toEqual([0, 60, 61]);
        expect(timed(script, "invalidate")).toEqual([]);
    });

    test("a token of thirty days is renewed when it is due, not before", async () => {
        const days = 30 * 24 * 3600;
        const script = server(days, undefined);
        const seen = await over(script, { auth: Auth.provider(Effect.succeed(root)) }, () =>
            Effect.gen(function* () {
                yield* tick(days - 61);
                const before = timed(script, "signin");
                yield* tick(1);
                return { before, after: timed(script, "signin") };
            }),
        );
        expect(seen.before).toEqual([0]);
        expect(seen.after).toEqual([0, days - 60]);
    });
});

describe("a failed renewal is reported on status.renewal, 2.2.2's error event (ruling 4)", () => {
    test("when it first failed, then once more when the session was invalidated for it", async () => {
        const script = server(120, undefined);
        const asked = asking((attempt) => attempt === 1);
        const seen = await over(script, { auth: Auth.provider(asked.provider) }, (db) =>
            Effect.scoped(
                Effect.gen(function* () {
                    const before = yield* db.status.renewal.current;
                    const reports = yield* Effect.forkScoped(
                        Stream.runCollect(Stream.take(db.status.renewal.changes, 3)),
                    );
                    yield* settle;
                    yield* tick(61);
                    const first = yield* db.status.renewal.current;
                    yield* tick(60);
                    return { before, first, all: [...(yield* Fiber.join(reports))] };
                }),
            ),
        );
        expect(seen.before).toBeUndefined();
        expect(seen.first?.session).toBeUndefined();
        expect(seen.first?.cause).toBeInstanceOf(SurrealAuthResolverError);
        // None, the first failure, then the last failure at the session's invalidation.
        expect(seen.all.map((each) => each?.cause._tag)).toEqual([
            undefined,
            "SurrealAuthResolverError",
            "SurrealAuthResolverError",
        ]);
        expect(seen.all[2]?.cause).not.toBe(seen.all[1]?.cause);
    });

    test("a renewal that recovers is reported once", async () => {
        const script = server(120, undefined);
        const asked = asking((attempt) => attempt !== 2);
        const seen = await over(script, { auth: Auth.provider(asked.provider) }, (db) =>
            Effect.gen(function* () {
                yield* tick(120);
                return yield* db.status.renewal.current;
            }),
        );
        expect(seen?.cause).toBeInstanceOf(SurrealAuthResolverError);
        expect(timed(script, "invalidate")).toEqual([]);
    });
});

describe("renewal by a provider that gives a token", () => {
    test("authenticates the session with the provider's next token, and keeps it the provider's", async () => {
        let given = 0;
        const provider = Effect.map(Clock.currentTimeMillis, (now) => {
            given += 1;
            return AccessToken(Redacted.make(jwt(Math.floor(now / 1000) + 120, given)));
        });
        const script = scripted(() => Effect.succeed(null));
        const seen = await over(script, { auth: Auth.provider(provider) }, (db) =>
            Effect.gen(function* () {
                yield* tick(60);
                const first = script.calls.map((call) => [call.method, call.params]);
                yield* tick(60);
                const token = yield* db.accessToken;
                return {
                    first,
                    all: script.calls.map((call) => call.method),
                    token: token === undefined ? undefined : Redacted.value(token),
                };
            }),
        );
        expect(seen.first).toEqual([
            ["authenticate", [jwt(120, 1)]],
            ["authenticate", [jwt(180, 2)]],
        ]);
        expect(seen.all).toEqual(["authenticate", "authenticate", "authenticate"]);
        expect(seen.token).toBe(jwt(240, 3));
    });
});

describe("a fork of a provider session", () => {
    test("is the provider's too: its renewal signs it in with the provider, as 2.2.2's clone did", async () => {
        const script = server(120, undefined);
        const seen = await over(script, { auth: Auth.provider(Effect.succeed(root)) }, (db) =>
            Effect.scoped(
                Effect.gen(function* () {
                    yield* db.fork;
                    yield* tick(60);
                    return script.calls
                        .filter((call) => call.method !== "use" && call.method !== "let")
                        .map((call) => `${call.method}${call.session === other ? " fork" : ""}`);
                }),
            ).pipe(Effect.provide(Layer.succeed(Capability.Sessions, sessionsOf(script)))),
        );
        expect(seen.filter((each) => each.endsWith("fork"))).toEqual([
            "attach fork",
            "authenticate fork",
            "signin fork",
        ]);
        expect(seen).not.toContain("invalidate fork");
    });

    test("a fork of the caller's own sign-in is not the provider's", async () => {
        const script = server(120, undefined);
        const seen = await over(script, { auth: Auth.provider(Effect.succeed(root)) }, (db) =>
            Effect.scoped(
                Effect.gen(function* () {
                    yield* db.signin(root);
                    yield* db.fork;
                    yield* tick(60);
                    return script.calls
                        .filter((call) => call.session === other)
                        .map((call) => call.method);
                }),
            ).pipe(Effect.provide(Layer.succeed(Capability.Sessions, sessionsOf(script)))),
        );
        expect(seen).toEqual(["attach", "authenticate", "invalidate"]);
    });
});

describe("the renewal's options, read by their names", () => {
    test("expiryMargin and invalidateOnExpiry given through getters of a class are read", async () => {
        const script = server(120, undefined);
        class Config {
            get auth() {
                return Auth.provider(Effect.succeed(root));
            }
            get expiryMargin() {
                return "10 seconds" as const;
            }
            get invalidateOnExpiry() {
                return true;
            }
        }
        const seen = await over(script, new Config(), () =>
            Effect.gen(function* () {
                yield* tick(109);
                const before = methods(script.calls);
                yield* tick(1);
                return { before, after: methods(script.calls) };
            }),
        );
        expect(seen.before).toEqual(["signin"]);
        expect(seen.after).toEqual(["signin", "invalidate"]);
    });
});

describe("a renewal's sign-in against the caller's own calls", () => {
    test("a call of the caller's made as the renewal begins refuses its sign-in", async () => {
        let identities = 0;
        let reads = 0;
        const sent: Array<number> = [];
        const access = AccessToken(Redacted.make(jwt(120)));
        const tokens = { access, refresh: undefined };
        const view: SessionView = {
            namespace: undefined,
            database: undefined,
            variables: {},
            access,
            refresh: undefined,
            own: false,
            provider: Effect.succeed(root),
        };
        const target: Renewable = {
            session: {
                tokens: { current: Effect.succeed(tokens), changes: Stream.make(tokens) },
                refresh: () => Effect.die("the session has no refresh token"),
                invalidate: Effect.void,
            },
            renewal: {
                identities: Effect.sync(() => identities),
                superseded: (mark) => Effect.sync(() => identities !== mark),
                // Refused, as the transport's write-time check refuses it, once the count moved.
                signin: (_credentials, mark) =>
                    Effect.suspend(() => {
                        if (identities !== mark) {
                            return Effect.fail(new SurrealUsageError({ reason: "session-closed" }));
                        }
                        sent.push(mark);
                        return Effect.succeed({
                            access: AccessToken(Redacted.make(jwt(240))),
                            refresh: undefined,
                        });
                    }),
                authenticate: () => Effect.die("the provider gives credentials"),
            },
            view: {
                // The caller's sign-in is made as the renewal first reads the session.
                current: Effect.sync(() => {
                    reads += 1;
                    if (reads === 1) identities += 1;
                    return view;
                }),
                changes: Stream.make(view),
            },
            report: () => Effect.void,
            handOver: () => Effect.void,
        };
        await run(Effect.andThen(renewing(target, {}), tick(61)));
        expect(reads).toBeGreaterThan(0);
        expect(sent).toEqual([]);
    });
});

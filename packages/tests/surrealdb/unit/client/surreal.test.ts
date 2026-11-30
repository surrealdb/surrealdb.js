/**
 * Run-time tests of the client's layer over a scripted transport: what a type cannot show.
 * The layers' channels are proved in `typecheck/client/layers.ts`.
 *
 * - What starting the client fails with (decision 23): a refused sign-in and a failed provider
 *   as themselves, and a call of the start that failed as `SurrealConnectError`.
 * - `newSession` refuses a capability of another connection before anything is sent
 *   (`other-connection`).
 */
import { describe, expect, test } from "bun:test";
import { Table, Uuid } from "@surrealdb/sqon";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
    AccessToken,
    Database,
    LiveQueryId,
    Namespace,
    type SessionId,
} from "../../../../sdk/src/Brand.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import {
    SurrealAuthResolverError,
    SurrealConnectionUnavailableError,
    SurrealNotAllowedError,
    SurrealTimeoutError,
    SurrealValidationError,
} from "../../../../sdk/src/errors.ts";
import { Auth } from "../../../../sdk/src/Session.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import {
    type Call,
    connection,
    type Restored,
    SurrealTransport,
    type TransportShape,
} from "../../../../sdk/src/transport/Transport.ts";
import { ok, scripted } from "./scripted.ts";
import { scriptedTransactions } from "./tx-live-fakes.ts";

const errorOf = <A, E>(exit: Exit.Exit<A, E>) => {
    if (Exit.isSuccess(exit)) throw new Error("expected a failure");
    const found = Cause.findErrorOption(exit.cause);
    if (found._tag === "None") throw new Error(Cause.pretty(exit.cause));
    return found.value;
};

const refusedToken = new SurrealNotAllowedError({
    code: -32002,
    message: "There was a problem with authentication",
    details: { kind: "Auth", details: { kind: "InvalidAuth" } },
    statement: undefined,
});

const root = { username: "root", password: Redacted.make("secret") };
const token = AccessToken(Redacted.make("token-1"));
// A session id is sealed: only a transport makes one. This test stands in for a transport.
const sessionId = "00000000-0000-4000-8000-000000000001" as SessionId; // type assertion: a scripted transport's session

/** The client over a scripted transport. */
const client = (
    answer: Parameters<typeof scripted>[0],
    config: Parameters<typeof Surreal.layer>[0] = {},
) => {
    const script = scripted(answer);
    const layer = Surreal.layer(config).pipe(
        Layer.provide(Layer.succeed(SurrealTransport, script.transport)),
    );
    const using = <A, E>(program: (db: Surreal["Service"]) => Effect.Effect<A, E>) =>
        Effect.runPromiseExit(
            Effect.provide(
                Effect.gen(function* () {
                    return yield* program(yield* Surreal);
                }),
                layer,
            ),
        );
    return { ...script, using };
};

const answering = (method: string, value: unknown) => (call: Call) =>
    Effect.succeed(call.method === method ? value : null);

describe("starting the client (decision 23)", () => {
    test("applies the configuration before the client is built", async () => {
        const { calls, using } = client(answering("signin", "t"), {
            namespace: Namespace("app"),
            database: Database("main"),
            auth: Auth.provider(Effect.succeed(root)),
        });
        await using(() => Effect.void);
        expect(calls.map((call) => call.method)).toEqual(["use", "signin"]);
    });

    test("a refused sign-in and a failed provider fail it as themselves", async () => {
        const refused = client(() => Effect.fail(refusedToken), { auth: Auth.token(token) });
        expect(errorOf(await refused.using(() => Effect.void))).toMatchObject({
            _tag: "SurrealAuthenticationError",
        });
        const resolver = new SurrealAuthResolverError({ cause: "down" });
        const failed = client(undefined, { auth: Auth.provider(Effect.fail(resolver)) });
        expect(errorOf(await failed.using(() => Effect.void))).toBe(resolver);
    });

    test("another call of the start that failed is SurrealConnectError with it as the cause", async () => {
        const invalid = new SurrealValidationError({
            code: -32602,
            message: "bad",
            details: undefined,
            statement: undefined,
        });
        const { using } = client(() => Effect.fail(invalid), { namespace: Namespace("app") });
        expect(errorOf(await using(() => Effect.void))).toMatchObject({
            _tag: "SurrealConnectError",
            cause: invalid,
        });
    });
});

describe("newSession", () => {
    test("refuses a sessions capability of another connection, and sends nothing", async () => {
        const { calls, using } = client(undefined);
        let attached = 0;
        const foreign = Layer.succeed(Capability.Sessions, {
            capability: "sessions",
            connection: connection(),
            attach: Effect.sync(() => {
                attached += 1;
                throw new Error("unreachable");
            }),
            detach: () => Effect.void,
        });
        const exit = await using((db) => Effect.scoped(Effect.provide(db.newSession(), foreign)));
        expect(errorOf(exit)).toMatchObject({
            _tag: "SurrealUsageError",
            reason: "other-connection",
        });
        expect(attached).toBe(0);
        expect(calls).toEqual([]);
    });
});

/** A sessions capability of the scripted transport's own connection, attaching one session. */
// The session is attached through the transport, as a real transport attaches one, so that the
// transport knows it and keeps its view (N03).
const sessionsOf = (transport: TransportShape) =>
    Layer.succeed(Capability.Sessions, {
        capability: "sessions",
        connection: transport.connection,
        attach: Effect.as(
            Effect.orDie(transport.request({ method: "attach", params: [], session: sessionId })),
            sessionId,
        ),
        detach: () => Effect.void,
    });

describe("one copy of a session's state (N03)", () => {
    test("a session signed in by its provider shows that token, and revoke sends it", async () => {
        const { calls, transport, using } = client(
            answering("signin", { access: "t-provided", refresh: "r-provided" }),
        );
        const exit = await using((db) =>
            Effect.scoped(
                Effect.gen(function* () {
                    const kept = yield* db.newSession({
                        auth: Auth.provider(Effect.succeed(root)),
                    });
                    const shown = yield* kept.accessToken;
                    yield* kept.revoke();
                    return shown;
                }),
            ).pipe(Effect.provide(sessionsOf(transport))),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(exit.value === undefined ? undefined : Redacted.value(exit.value)).toBe(
            "t-provided",
        );
        expect(calls.map((call) => call.method)).toContain("revoke");
    });

    test("use shows what the server answered it selected", async () => {
        const { using } = client(answering("use", { namespace: "main", database: "main" }));
        const exit = await using((db) =>
            Effect.gen(function* () {
                yield* db.use({});
                return [yield* db.namespace, yield* db.database];
            }),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(exit.value).toEqual([Namespace("main"), Database("main")]);
    });
});

describe("a session that was detached (admit)", () => {
    test("a call that waited is checked again when written: detached, it is refused (N08)", async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let entered: () => void = () => undefined;
        const reached = new Promise<void>((resolve) => {
            entered = resolve;
        });
        // The transport holds the query, as one whose socket is down, then runs the call's
        // check where it would write it.
        const { transport, using } = client((call) =>
            call.method === "query"
                ? Effect.promise(async () => {
                      entered();
                      await gate;
                      const check = "recheck" in call ? call.recheck : undefined;
                      const refusal = typeof check === "function" ? check() : "no check";
                      return [ok(refusal === undefined ? "written" : refusal)];
                  })
                : Effect.succeed(null),
        );
        const exit = await using((db) =>
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const kept = yield* Scope.provide(scope)(db.newSession());
                const fiber = yield* Effect.forkChild(kept.query("RETURN 1"));
                yield* Effect.promise(() => reached);
                yield* Scope.close(scope, Exit.void);
                release();
                return yield* Fiber.join(fiber);
            }).pipe(Effect.provide(sessionsOf(transport))),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(exit.value).toEqual([expect.objectContaining({ reason: "session-closed" })]);
    });

    test("forks no session, and sends nothing (N17)", async () => {
        const { calls, transport, using } = client(undefined);
        const exit = await using((db) =>
            Effect.gen(function* () {
                const kept = yield* Effect.scoped(db.newSession());
                const before = calls.length;
                const forked = yield* Effect.exit(Effect.scoped(kept.fork));
                return { forked, sent: calls.length - before };
            }).pipe(Effect.provide(sessionsOf(transport))),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(errorOf(exit.value.forked)).toMatchObject({ reason: "session-closed" });
        expect(exit.value.sent).toBe(0);
    });

    test("starts no transaction of either kind, and sends nothing", async () => {
        const { calls, transport, using } = client(undefined);
        const exit = await using((db) =>
            Effect.gen(function* () {
                const kept = yield* Effect.scoped(db.newSession());
                const before = calls.length;
                const batch = yield* Effect.exit(kept.transaction(["RETURN 1"]));
                const interactive = yield* Effect.exit(kept.withTransaction(() => Effect.void));
                return { batch, interactive, sent: calls.length - before };
            }).pipe(
                Effect.provide(
                    Layer.mergeAll(
                        sessionsOf(transport),
                        Layer.succeed(Capability.Transactions, {
                            capability: "transactions",
                            connection: transport.connection,
                            begin: () => Effect.die("begin was sent"),
                            commit: () => Effect.die("commit was sent"),
                            cancel: () => Effect.die("cancel was sent"),
                        }),
                    ),
                ),
            ),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(errorOf(exit.value.batch)).toMatchObject({ reason: "session-closed" });
        expect(errorOf(exit.value.interactive)).toMatchObject({ reason: "session-closed" });
        expect(exit.value.sent).toBe(0);
    });

    test("registers and attaches no live query, and sends nothing", async () => {
        const { calls, transport, using } = client(undefined);
        const exit = await using((db) =>
            Effect.gen(function* () {
                const kept = yield* Effect.scoped(db.newSession());
                const before = calls.length;
                const live = yield* Effect.exit(Effect.scoped(kept.live(new Table("person"))));
                const attached = yield* Effect.exit(Effect.scoped(kept.liveOf(LiveQueryId("q"))));
                return { live, attached, sent: calls.length - before };
            }).pipe(
                Effect.provide(
                    Layer.mergeAll(
                        sessionsOf(transport),
                        Layer.succeed(Capability.Live, {
                            capability: "live",
                            connection: transport.connection,
                            notifications: () => Stream.die("a notification was read"),
                        }),
                    ),
                ),
            ),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(errorOf(exit.value.live)).toMatchObject({ reason: "session-closed" });
        expect(errorOf(exit.value.attached)).toMatchObject({ reason: "session-closed" });
        expect(exit.value.sent).toBe(0);
    });
});

describe("requestTimeout over any transport", () => {
    test("a call carries the request timeout to the transport, which decides sent (ruling 12)", async () => {
        const deadlines: Array<number | undefined> = [];
        const { using } = client(
            (call) => {
                if (call.method !== "query") return Effect.void;
                deadlines.push(
                    call.timeout === undefined ? undefined : Duration.toMillis(call.timeout),
                );
                return Effect.fail(new SurrealTimeoutError({ sent: false }));
            },
            { requestTimeout: "20 millis" },
        );
        const exit = await using((db) => db.query("RETURN 1"));
        const error = errorOf(exit);
        expect(error).toBeInstanceOf(SurrealTimeoutError);
        // The transport's answer stands: the client does not say the call was sent.
        expect(error).toMatchObject({ sent: false });
        expect(deadlines).toHaveLength(1);
        expect(deadlines[0]).toBeLessThanOrEqual(20);
        expect(deadlines[0]).toBeGreaterThan(0);
    });

    test("a call within the time is answered", async () => {
        const { using } = client(undefined, { requestTimeout: "1 second" });
        const exit = await using((db) => db.query("RETURN 1"));
        expect(Exit.isSuccess(exit)).toBe(true);
    });
});

/** The client over a scripted transport, with the transport's own extra members. */
const clientOver = (
    script: ReturnType<typeof scripted>,
    config: Parameters<typeof Surreal.layer>[0] = {},
) => {
    const layer = Surreal.layer(config).pipe(
        Layer.provide(Layer.succeed(SurrealTransport, script.transport)),
    );
    return <A, E>(program: (db: Surreal["Service"]) => Effect.Effect<A, E>) =>
        Effect.runPromiseExit(
            Effect.provide(
                Effect.gen(function* () {
                    return yield* program(yield* Surreal);
                }),
                layer,
            ),
        );
};

const refusingAuthenticate = (call: Call) =>
    call.method === "authenticate" ? Effect.fail(refusedToken) : Effect.succeed([ok(null)]);

describe("starting in the background (decision 23)", () => {
    test("a refused sign-in fails every later call, and nothing more is sent", async () => {
        const { calls, using } = client(refusingAuthenticate, {
            auth: Auth.token(token),
            startup: "background",
        });
        const exit = await using((db) =>
            Effect.gen(function* () {
                const started = yield* Effect.exit(db.startup);
                const query = yield* Effect.exit(db.query("DELETE person"));
                const batch = yield* Effect.exit(db.transaction(["DELETE person"]));
                const status = yield* db.status.current;
                return { started, query, batch, status };
            }),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        const refusal = errorOf(exit.value.started);
        expect(refusal).toMatchObject({ _tag: "SurrealAuthenticationError" });
        for (const call of [exit.value.query, exit.value.batch]) {
            const error = errorOf(call);
            expect(error).toBeInstanceOf(SurrealConnectionUnavailableError);
            expect(error).toMatchObject({ reason: "startup-failed", cause: refusal });
        }
        expect(exit.value.status).toBe("closed");
        // Only the start's own call was received.
        expect(calls.map((call) => call.method)).toEqual(["authenticate"]);
    });

    test("after a failed start a begin is not sent through the transactions capability", async () => {
        const script = scripted(refusingAuthenticate);
        const transactions = scriptedTransactions(script.transport.connection);
        const layer = Surreal.layer({ auth: Auth.token(token), startup: "background" }).pipe(
            Layer.provide(Layer.succeed(SurrealTransport, script.transport)),
        );
        const exit = await Effect.runPromiseExit(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const started = yield* Effect.exit(db.startup);
                    const interactive = yield* Effect.exit(
                        db.withTransaction((tx) => tx.query("DELETE person")),
                    );
                    return { started, interactive };
                }),
                Layer.merge(layer, Layer.succeed(Capability.Transactions, transactions.shape)),
            ),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        const refusal = errorOf(exit.value.started);
        expect(errorOf(exit.value.interactive)).toMatchObject({
            _tag: "SurrealConnectionUnavailableError",
            reason: "startup-failed",
            cause: refusal,
        });
        expect(transactions.steps).toEqual([]);
        expect(script.calls.map((call) => call.method)).toEqual(["authenticate"]);
    });

    test("a failed provider fails every later call, and nothing is sent", async () => {
        const resolver = new SurrealAuthResolverError({ cause: "down" });
        const { calls, using } = client(undefined, {
            auth: Auth.provider(Effect.fail(resolver)),
            startup: "background",
        });
        const exit = await using((db) => db.select(new Table("person")));
        expect(errorOf(exit)).toMatchObject({ reason: "startup-failed", cause: resolver });
        expect(calls).toEqual([]);
    });

    test("a call waits for the start, and is sent after it", async () => {
        const { calls, using } = client(
            (call) => Effect.succeed(call.method === "signin" ? "t" : [ok(null)]),
            {
                namespace: Namespace("app"),
                auth: Auth.provider(Effect.succeed(root)),
                startup: "background",
            },
        );
        const exit = await using((db) => db.query("RETURN 1"));
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(calls.map((call) => call.method)).toEqual(["use", "signin", "query"]);
    });

    test("startup succeeds once a background start has succeeded, and at once when connected", async () => {
        const background = client(undefined, { startup: "background" });
        expect(Exit.isSuccess(await background.using((db) => db.startup))).toBe(true);
        const connected = client(undefined);
        expect(Exit.isSuccess(await connected.using((db) => db.startup))).toBe(true);
    });
});

describe("one deadline over the wait for the start and the request (decision 19)", () => {
    test("a provider that never answers: the call fails as not sent at the timeout", async () => {
        const { calls, transport } = scripted();
        const layer = Surreal.layer({
            auth: Auth.provider(Effect.never),
            startup: "background",
            requestTimeout: "1 second",
        }).pipe(Layer.provide(Layer.succeed(SurrealTransport, transport)));
        const exit = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const call = yield* Effect.forkScoped(Effect.exit(db.query("RETURN 1")));
                    yield* TestClock.adjust("999 millis");
                    const early = call.pollUnsafe();
                    yield* TestClock.adjust("1 millis");
                    return { early, settled: yield* Fiber.join(call) };
                }).pipe(Effect.provide(Layer.provideMerge(layer, TestClock.layer()))),
            ),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(exit.value.early).toBeUndefined();
        const error = errorOf(exit.value.settled);
        expect(error).toBeInstanceOf(SurrealTimeoutError);
        expect(error).toMatchObject({ sent: false });
        expect(calls).toEqual([]);
    });
});

describe("who signs in first (decision 24)", () => {
    test("the provider is handed to the transport only after the start signed in with it", async () => {
        const events: Array<string> = [];
        const script = scripted((call) => {
            events.push(call.method);
            return Effect.succeed(call.method === "signin" ? "t" : null);
        });
        const transport: TransportShape = {
            ...script.transport,
            credentials: (_session, provider) =>
                Effect.sync(() => {
                    events.push(provider === undefined ? "credentials: none" : "credentials");
                }),
        };
        const using = clientOver(
            { ...script, transport },
            { namespace: Namespace("app"), auth: Auth.provider(Effect.succeed(root)) },
        );
        await using(() => Effect.void);
        expect(events).toEqual(["use", "signin", "credentials"]);
    });

    test("a start that fails hands the transport no provider", async () => {
        const events: Array<string> = [];
        const script = scripted((call) => {
            events.push(call.method);
            return Effect.fail(refusedToken);
        });
        const transport: TransportShape = {
            ...script.transport,
            credentials: () => Effect.sync(() => events.push("credentials")),
        };
        const using = clientOver(
            { ...script, transport },
            { auth: Auth.provider(Effect.succeed(root)) },
        );
        expect(Exit.isFailure(await using(() => Effect.void))).toBe(true);
        expect(events).toEqual(["signin"]);
    });
});

describe("what a restore did (decision 24)", () => {
    // The transport is the one owner of what a session is (N03): a report says what a restore
    // did, and the client copies nothing from it. The WebSocket transport's own view after a
    // restore left unauthenticated is proved in `fault/restore.test.ts`.
    test("a report changes nothing the client shows: accessToken is the transport's view", async () => {
        const script = scripted();
        const transport: TransportShape = {
            ...script.transport,
            restores: Stream.make({
                session: undefined,
                authentication: "unauthenticated",
                refusals: [],
            }),
        };
        const using = clientOver({ ...script, transport }, { auth: Auth.token(token) });
        const exit = await using((db) =>
            Effect.gen(function* () {
                // The reader runs in the client's scope; let it take the report.
                yield* Effect.yieldNow;
                return yield* db.accessToken;
            }),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        const held = Effect.runSync(script.transport.session(undefined).current)?.access;
        expect(held === undefined ? undefined : Redacted.value(held)).toBe(Redacted.value(token));
        expect(exit.value === undefined ? undefined : Redacted.value(exit.value)).toBe(
            Redacted.value(token),
        );
    });

    test("the first socket's report does not take the token the start is about to use", async () => {
        const reports = Effect.runSync(PubSub.unbounded<Restored>());
        const script = scripted();
        const transport: TransportShape = {
            ...script.transport,
            // The transport reports the first handshake as it becomes ready, before the client's
            // start has authenticated anything.
            // A reader already subscribed has the time to take the report.
            ready: Effect.andThen(
                Effect.andThen(
                    Effect.sleep("5 millis"),
                    PubSub.publish(reports, {
                        session: undefined,
                        authentication: "unauthenticated",
                        refusals: [],
                    }),
                ),
                Effect.sleep("5 millis"),
            ),
            restores: Stream.fromPubSub(reports),
        };
        const using = clientOver({ ...script, transport }, { auth: Auth.token(token) });
        const exit = await using((db) => Effect.andThen(Effect.yieldNow, db.accessToken));
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(exit.value === undefined ? undefined : Redacted.value(exit.value)).toBe(
            Redacted.value(token),
        );
        expect(script.calls.map((call) => call.method)).toEqual(["authenticate"]);
    });

    test("a session restored with its token keeps it", async () => {
        const script = scripted();
        const transport: TransportShape = {
            ...script.transport,
            restores: Stream.make({ session: undefined, authentication: "token", refusals: [] }),
        };
        const using = clientOver({ ...script, transport }, { auth: Auth.token(token) });
        const exit = await using((db) => Effect.andThen(Effect.yieldNow, db.accessToken));
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(exit.value === undefined ? undefined : Redacted.value(exit.value)).toBe(
            Redacted.value(token),
        );
    });
});

describe("closing a session with a live query (decision 21)", () => {
    test("in the same scope, the live query is killed before the session is detached", async () => {
        const events: Array<string> = [];
        const script = scripted((call) => {
            events.push(`${call.method} ${String(call.params[0]).split(" ")[0]}`);
            return Effect.succeed([ok(new Uuid("00000000-0000-4000-8000-000000000009"))]);
        });
        const capabilities = Layer.mergeAll(
            Layer.succeed(Capability.Sessions, {
                capability: "sessions",
                connection: script.transport.connection,
                attach: Effect.sync(() => {
                    events.push("attach");
                    return sessionId;
                }),
                detach: () =>
                    Effect.sync(() => {
                        events.push("detach");
                    }),
            }),
            Layer.succeed(Capability.Live, {
                capability: "live",
                connection: script.transport.connection,
                notifications: () => Stream.never,
            }),
        );
        const using = clientOver(script);
        const exit = await using((db) =>
            Effect.scoped(
                Effect.gen(function* () {
                    const kept = yield* db.newSession();
                    yield* kept.live(new Table("person"));
                }),
            ).pipe(Effect.provide(capabilities)),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(events).toEqual(["attach", "query LIVE", "query KILL", "detach"]);
    });
});

describe("health (decision 8, as ruled on F26)", () => {
    test("a transport that asks the health endpoint is asked, and no call is sent", async () => {
        const script = scripted();
        let asked = 0;
        const transport: TransportShape = {
            ...script.transport,
            health: Effect.sync(() => {
                asked += 1;
            }),
        };
        const exit = await clientOver({ ...script, transport })((db) => db.health);
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(asked).toBe(1);
        expect(script.calls.map((call) => call.method)).not.toContain("ping");
    });

    test("a transport with no health endpoint, as an engine, is sent ping", async () => {
        const script = scripted();
        const transport: TransportShape = { ...script.transport, health: undefined };
        const exit = await clientOver({ ...script, transport })((db) => db.health);
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(script.calls.map((call) => call.method)).toContain("ping");
    });
});

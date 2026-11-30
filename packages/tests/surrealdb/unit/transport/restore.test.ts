/**
 * Restoring sessions after a reconnect (decision 24), through the WebSocket transport, against a
 * scripted server under a test clock.
 *
 * The driver attaches each session, selects its namespace and database, sets its variables and
 * authenticates it, and only then releases the calls that waited. It authenticates with a valid
 * access token if it has one, then with the application's credentials provider, then with an
 * unspent refresh token; otherwise the session is unauthenticated and the transport says so. A
 * refresh or a sign-in whose outcome is unknown is never sent again.
 *
 * The types prove the parts they can: a restore's own calls are `attach`, `use` and `let` only,
 * and a refresh needs a `Spent` record (`typecheck/transport/sessions.ts`). The ledger's property
 * is in `sessions.test.ts`. These tests cover the order of the calls on the wire.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type { SessionId } from "../../../../sdk/src/Brand.ts";
import { SurrealAuthResolverError } from "../../../../sdk/src/errors.ts";
import { connect } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "./clock.ts";
import { answer, type FakeServer, fakeServer } from "./fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";
const everySecond = Schedule.spaced("1 second");

/** A JWT whose expiry is `exp` seconds after the test clock's start. */
const jwt = (exp: number): string => {
    const part = (value: unknown) =>
        btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    return `${part({ alg: "none" })}.${part({ exp })}.signature`;
};
const valid = jwt(3600);
/** Within the 60 second margin at the start of the clock: not reused. */
const expiring = jwt(30);

type Server = FakeServer;

/** The methods each socket received, in order. */
const methodsOn = (server: Server) =>
    server.sockets.map((socket) =>
        server.received.filter((each) => each.socket === socket).map((each) => each.method),
    );

/** Drops the socket open now, and lets the supervisor dial the next one and start its handshake. */
const drop = (server: Server, index: number) =>
    Effect.gen(function* () {
        server.sockets[index]?.emit("close", { code: 1006 });
        yield* settle;
        yield* TestClock.adjust("1 second");
        yield* settle;
    });

describe("decision 24: authenticating a session again", () => {
    test("a valid access token is given back with authenticate, before the calls that waited", async () => {
        const server = fakeServer();
        const reports = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const reports = yield* Effect.forkScoped(
                    Stream.runCollect(Stream.take(connection.restores, 1)),
                );
                const signin = yield* Effect.forkScoped(
                    connection.request({ method: "signin", params: [{ user: "u", pass: "p" }] }),
                );
                yield* settle;
                answer(server, "signin", { access: valid, refresh: "r" });
                yield* Fiber.join(signin);
                yield* drop(server, 0);
                const query = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["RETURN 1"] }),
                );
                yield* settle;
                const [authenticate] = server.pending("authenticate");
                expect(authenticate?.params).toEqual([valid]);
                expect(server.pending("query")).toHaveLength(0);
                answer(server, "authenticate", null);
                yield* settle;
                answer(server, "query", 1);
                yield* Fiber.join(query);
                return yield* Fiber.join(reports);
            }),
        );
        expect(reports).toEqual([{ session: undefined, authentication: "token", refusals: [] }]);
        expect(methodsOn(server)).toEqual([
            ["version", "signin"],
            ["version", "authenticate", "query"],
        ]);
    });

    test("an expiring token: the provider's credentials sign in, and the new tokens are kept", async () => {
        const server = fakeServer();
        const reports = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const reports = yield* Effect.forkScoped(
                    Stream.runCollect(Stream.take(connection.restores, 2)),
                );
                // The client signs in with the provider's credentials, then hands it over.
                const signin = yield* Effect.forkScoped(
                    connection.request({ method: "signin", params: [{}] }),
                );
                yield* settle;
                answer(server, "signin", { access: expiring, refresh: "r" });
                yield* Fiber.join(signin);
                yield* connection.credentials(
                    undefined,
                    Effect.succeed({ username: "root", password: Redacted.make("secret") }),
                );
                yield* drop(server, 0);
                const [signedIn] = server.pending("signin");
                expect(signedIn?.params).toEqual([{ user: "root", pass: "secret" }]);
                answer(server, "signin", { access: valid, refresh: "r2" });
                yield* settle;
                // The tokens the provider's sign-in gave are what the next socket uses.
                yield* drop(server, 1);
                const [authenticate] = server.pending("authenticate");
                expect(authenticate?.params).toEqual([valid]);
                answer(server, "authenticate", null);
                return yield* Fiber.join(reports);
            }),
        );
        // The report of the sign-in holds the tokens it gave, which the client keeps (N03).
        expect(
            reports.map(({ access, refresh, ...rest }) => ({
                ...rest,
                ...(access === undefined ? {} : { access: Redacted.value(access) }),
                ...(refresh === undefined ? {} : { refresh: Redacted.value(refresh) }),
            })),
        ).toEqual([
            {
                session: undefined,
                authentication: "credentials",
                refusals: [],
                access: valid,
                refresh: "r2",
            },
            { session: undefined, authentication: "token", refusals: [] },
        ]);
        expect(methodsOn(server)).toEqual([
            ["version", "signin"],
            ["version", "signin"],
            ["version", "authenticate"],
        ]);
    });

    test("a refresh whose outcome is unknown is never sent again: the session is unauthenticated", async () => {
        const server = fakeServer();
        const reports = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const reports = yield* Effect.forkScoped(
                    Stream.runCollect(Stream.take(connection.restores, 1)),
                );
                const signin = yield* Effect.forkScoped(
                    connection.request({ method: "signin", params: [{}] }),
                );
                yield* settle;
                answer(server, "signin", { access: expiring, refresh: "single-use" });
                yield* Fiber.join(signin);
                const query = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["RETURN 1"] }),
                );
                yield* drop(server, 0);
                // The refresh is written and its socket drops before it is answered: the token
                // may have been spent on the server.
                const [refresh] = server.pending("refresh");
                expect(refresh?.params).toEqual([{ access: expiring, refresh: "single-use" }]);
                yield* drop(server, 1);
                yield* settle;
                answer(server, "query", 1);
                yield* Fiber.join(query);
                return yield* Fiber.join(reports);
            }),
        );
        expect(reports).toEqual([
            { session: undefined, authentication: "unauthenticated", refusals: [] },
        ]);
        expect(server.received.filter((each) => each.method === "refresh")).toHaveLength(1);
        expect(methodsOn(server)).toEqual([
            ["version", "signin"],
            ["version", "refresh"],
            ["version", "query"],
        ]);
    });

    test("a rejected token and a failed provider fall through to the refresh token", async () => {
        const server = fakeServer();
        const reports = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const reports = yield* Effect.forkScoped(
                    Stream.runCollect(Stream.take(connection.restores, 1)),
                );
                const signin = yield* Effect.forkScoped(
                    connection.request({ method: "signin", params: [{}] }),
                );
                yield* settle;
                answer(server, "signin", { access: valid, refresh: "r" });
                yield* Fiber.join(signin);
                yield* connection.credentials(
                    undefined,
                    Effect.fail(new SurrealAuthResolverError({ cause: "the vault is down" })),
                );
                yield* drop(server, 0);
                const [authenticate] = server.pending("authenticate");
                if (authenticate === undefined) throw new Error("no authenticate");
                server.error(authenticate, {
                    code: -32000,
                    kind: "NotAllowed",
                    message: "",
                    details: { kind: "Auth", details: { kind: "InvalidAuth" } },
                });
                yield* settle;
                answer(server, "refresh", { access: valid, refresh: "r2" });
                return yield* Fiber.join(reports);
            }),
        );
        expect(reports.map((each) => each.authentication)).toEqual(["refresh"]);
        // The token's refusal and the provider's failure are both in the report (F12).
        expect(reports[0]?.refusals.map((each) => each._tag)).toEqual([
            "SurrealNotAllowedError",
            "SurrealAuthResolverError",
        ]);
        expect(methodsOn(server)).toEqual([
            ["version", "signin"],
            ["version", "authenticate", "refresh"],
        ]);
    });

    test("an attached session is attached, selects, sets and authenticates, in that order", async () => {
        const server = fakeServer();
        // type assertion: a session's id is sealed, and the test names one the server accepts.
        const session = "0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f70" as SessionId;
        await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                for (const [method, params, result] of [
                    ["attach", undefined, null],
                    ["use", ["ns", "db"], null],
                    ["let", ["x", 1], null],
                    ["signin", [{}], valid],
                ] as const) {
                    const fiber = yield* Effect.forkScoped(
                        connection.request(
                            params === undefined
                                ? { method, session }
                                : { method, params, session },
                        ),
                    );
                    yield* settle;
                    answer(server, method, result);
                    yield* Fiber.join(fiber);
                }
                const query = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["RETURN 1"], session }),
                );
                yield* drop(server, 0);
                for (const method of ["attach", "use", "let", "authenticate"]) {
                    answer(server, method, null);
                    yield* settle;
                }
                answer(server, "query", 1);
                yield* Fiber.join(query);
            }),
        );
        expect(methodsOn(server)[1]).toEqual([
            "version",
            "attach",
            "use",
            "let",
            "authenticate",
            "query",
        ]);
        const restored = server.received.filter(
            (each) => each.socket === server.sockets[1] && each.method !== "version",
        );
        expect(restored.every((each) => String(each.session) === session)).toBe(true);
    });

    test("F02: after the caller's own sign-in, the provider is not used: the session restores unauthenticated", async () => {
        const server = fakeServer();
        let asked = 0;
        const reports = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const reports = yield* Effect.forkScoped(
                    Stream.runCollect(Stream.take(connection.restores, 1)),
                );
                // The session is the provider's: its sign-in, then the hand-over.
                const first = yield* Effect.forkScoped(
                    connection.request({ method: "signin", params: [{}] }),
                );
                yield* settle;
                answer(server, "signin", valid);
                yield* Fiber.join(first);
                yield* connection.credentials(
                    undefined,
                    Effect.sync(() => {
                        asked += 1;
                        return { username: "root", password: Redacted.make("secret") };
                    }),
                );
                // The caller signs in as someone else, with a token inside its margin.
                const own = yield* Effect.forkScoped(
                    connection.request({
                        method: "signin",
                        params: [{ ac: "user", ns: "n", db: "d" }],
                    }),
                );
                yield* settle;
                answer(server, "signin", expiring);
                yield* Fiber.join(own);
                yield* drop(server, 0);
                return yield* Fiber.join(reports);
            }),
        );
        expect(asked).toBe(0);
        expect(reports).toEqual([
            { session: undefined, authentication: "unauthenticated", refusals: [] },
        ]);
        expect(methodsOn(server)).toEqual([["version", "signin", "signin"], ["version"]]);
    });

    test("F02: handing the provider over again makes the session the provider's once more", async () => {
        const server = fakeServer();
        const reports = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const reports = yield* Effect.forkScoped(
                    Stream.runCollect(Stream.take(connection.restores, 1)),
                );
                const own = yield* Effect.forkScoped(
                    connection.request({ method: "signin", params: [{}] }),
                );
                yield* settle;
                answer(server, "signin", expiring);
                yield* Fiber.join(own);
                yield* connection.credentials(
                    undefined,
                    Effect.succeed({ username: "root", password: Redacted.make("secret") }),
                );
                yield* drop(server, 0);
                answer(server, "signin", valid);
                return yield* Fiber.join(reports);
            }),
        );
        expect(reports.map((each) => each.authentication)).toEqual(["credentials"]);
        expect(methodsOn(server)).toEqual([
            ["version", "signin"],
            ["version", "signin"],
        ]);
    });

    test("F12: a provider that fails at a reconnect is in the report, and the session is unauthenticated", async () => {
        const server = fakeServer();
        const failure = new SurrealAuthResolverError({ cause: "the vault is down" });
        const reports = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const reports = yield* Effect.forkScoped(
                    Stream.runCollect(Stream.take(connection.restores, 1)),
                );
                const signin = yield* Effect.forkScoped(
                    connection.request({ method: "signin", params: [{}] }),
                );
                yield* settle;
                answer(server, "signin", expiring);
                yield* Fiber.join(signin);
                yield* connection.credentials(undefined, Effect.fail(failure));
                yield* drop(server, 0);
                return yield* Fiber.join(reports);
            }),
        );
        expect(reports).toEqual([
            { session: undefined, authentication: "unauthenticated", refusals: [failure] },
        ]);
        expect(reports[0]?.refusals[0]).toBe(failure);
        expect(methodsOn(server)).toEqual([["version", "signin"], ["version"]]);
    });
});

describe("N02: a restore call the server refuses", () => {
    test("a let of unknown outcome, refused on the next socket, is dropped and reported; the query runs", async () => {
        const server = fakeServer();
        const found = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const reports = yield* Effect.forkScoped(
                    Stream.runCollect(Stream.take(connection.restores, 1)),
                );
                // The `let` is written and the socket drops before its answer: its outcome is
                // unknown, so the ledger keeps it for the restore.
                const set = yield* Effect.forkScoped(
                    Effect.exit(connection.request({ method: "let", params: ["auth", 1] })),
                );
                yield* settle;
                yield* drop(server, 0);
                yield* Fiber.join(set);
                const refusedLet = server
                    .pending("let")
                    .find((each) => each.socket === server.sockets[1]);
                expect(refusedLet?.params).toEqual(["auth", 1]);
                if (refusedLet !== undefined) {
                    server.error(refusedLet, {
                        code: -32000,
                        message: "Cannot set protected variable",
                    });
                }
                yield* settle;
                const query = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["RETURN 2"] }),
                );
                yield* settle;
                answer(server, "query", 2);
                const answered = yield* Fiber.join(query);
                const status = yield* connection.status.current;
                // The next socket does not plan the refused `let` again.
                yield* drop(server, 1);
                const again = yield* Effect.forkScoped(
                    connection.request({ method: "query", params: ["RETURN 3"] }),
                );
                yield* settle;
                answer(server, "query", 3);
                yield* Fiber.join(again);
                return { answered, status, reports: yield* Fiber.join(reports) };
            }),
        );
        expect(found.answered).toBe(2);
        expect(found.status).toBe("connected");
        const [first] = found.reports;
        expect(first?.dropped?.map((each) => [each.method, each.variable])).toEqual([
            ["let", "auth"],
        ]);
        expect(methodsOn(server)).toEqual([
            ["version", "let"],
            ["version", "let", "query"],
            ["version", "query"],
        ]);
    });

    // Under ruling 16 a `let` refused before the session is authenticated is not dropped at once:
    // it is sent once more after. A socket lost in between drops nothing, and the next socket
    // restores the variable again; its final refusal is reported there.
    test("B-R08: a let refused on a socket lost in its handshake is sent again on the next, and its final refusal reported", async () => {
        const server = fakeServer();
        const found = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const reports = yield* Effect.forkScoped(
                    Stream.runCollect(Stream.take(connection.restores, 1)),
                );
                // The session signs in, so a restore authenticates it after its variables.
                const signin = yield* Effect.forkScoped(
                    connection.request({ method: "signin", params: [{ user: "u", pass: "p" }] }),
                );
                yield* settle;
                answer(server, "signin", { access: valid, refresh: "r" });
                yield* Fiber.join(signin);
                // A `let` of unknown outcome: the ledger keeps it for the restore.
                const set = yield* Effect.forkScoped(
                    Effect.exit(connection.request({ method: "let", params: ["auth", 1] })),
                );
                yield* settle;
                yield* drop(server, 0);
                yield* Fiber.join(set);
                // Socket 2 refuses the `let`, and is lost while it authenticates.
                const refusedLet = server
                    .pending("let")
                    .find((each) => each.socket === server.sockets[1]);
                if (refusedLet !== undefined) {
                    server.error(refusedLet, {
                        code: -32000,
                        message: "Cannot set protected variable",
                    });
                }
                yield* settle;
                expect(
                    server
                        .pending("authenticate")
                        .filter((each) => each.socket === server.sockets[1]),
                ).toHaveLength(1);
                yield* drop(server, 1);
                // Socket 3 refuses the `let` before and after it authenticates, and its
                // handshake finishes.
                const refuseOn = (index: number) => {
                    for (const each of server.pending("let")) {
                        if (each.socket === server.sockets[index]) {
                            server.error(each, {
                                code: -32000,
                                message: "Cannot set protected variable",
                            });
                        }
                    }
                };
                refuseOn(2);
                yield* settle;
                answer(server, "authenticate", null);
                yield* settle;
                refuseOn(2);
                yield* settle;
                return yield* Fiber.join(reports);
            }),
        );
        const [first] = found;
        expect(first?.authentication).toBe("token");
        expect(first?.dropped?.map((each) => [each.method, each.variable])).toEqual([
            ["let", "auth"],
        ]);
        expect(methodsOn(server)).toEqual([
            ["version", "signin", "let"],
            ["version", "let", "authenticate"],
            ["version", "let", "authenticate", "let"],
        ]);
    });

    test("B-R08: tokens a restore renewed on a socket lost later in its handshake are reported on the next", async () => {
        const server = fakeServer();
        // type assertion: a session's id is sealed, and the test names one the server accepts.
        const session = "0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f71" as SessionId;
        const renewed = jwt(7200);
        const found = await run(
            Effect.gen(function* () {
                const connection = yield* connect(url, {
                    dial: server.dial,
                    reconnect: everySecond,
                });
                const reports = yield* Effect.forkScoped(
                    Stream.runCollect(Stream.take(connection.restores, 2)),
                );
                // The connection's own session signs in with a token about to expire, so a
                // restore refreshes it; an attached session is restored after it.
                const signin = yield* Effect.forkScoped(
                    connection.request({ method: "signin", params: [{}] }),
                );
                yield* settle;
                answer(server, "signin", { access: expiring, refresh: "r" });
                yield* Fiber.join(signin);
                const attach = yield* Effect.forkScoped(
                    connection.request({ method: "attach", session }),
                );
                yield* settle;
                answer(server, "attach", null);
                yield* Fiber.join(attach);
                yield* drop(server, 0);
                // Socket 2 refreshes the tokens, and is lost while it attaches the session.
                answer(server, "refresh", { access: renewed, refresh: "r2" });
                yield* settle;
                expect(
                    server.pending("attach").filter((each) => each.socket === server.sockets[1]),
                ).toHaveLength(1);
                yield* drop(server, 1);
                // Socket 3 authenticates with the renewed token, and attaches the session.
                answer(server, "authenticate", null);
                yield* settle;
                answer(server, "attach", null);
                yield* settle;
                return yield* Fiber.join(reports);
            }),
        );
        const own = found.find((each) => each.session === undefined);
        expect(own?.authentication).toBe("token");
        expect(own?.access === undefined ? undefined : Redacted.value(own.access)).toBe(renewed);
        expect(own?.refresh === undefined ? undefined : Redacted.value(own.refresh)).toBe("r2");
        expect(methodsOn(server)).toEqual([
            ["version", "signin", "attach"],
            ["version", "refresh", "attach"],
            ["version", "authenticate", "attach"],
        ]);
    });
});

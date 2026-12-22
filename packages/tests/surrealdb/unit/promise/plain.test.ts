/**
 * The facade takes plain values: a string for each name, password, key and token, 2.2.2's
 * reconnect options, and a synchronous `expr`. Each is converted before the core sees it, so what
 * the server receives is what it receives from the core's own values.
 */

import { describe, expect, test } from "bun:test";
import {
    AccessToken,
    Auth,
    BoundQuery,
    Surreal,
    SurrealCallTerminatedError,
    SurrealConnectError,
    SurrealEncodeError,
    SurrealExpressionError,
    SurrealQueryError,
    type TransactionConflict,
} from "@surrealdb/effect";
import * as Facade from "@surrealdb/effect/promise";
import * as TestTransport from "@surrealdb/effect/testing";
import { Effect, Fiber, Layer, Redacted, type Schedule } from "effect";
import * as Clock from "effect/Clock";
import * as TestClock from "effect/testing/TestClock";
import { reconnectOf, retryConflictsOf } from "../../../../sdk/src/promise/plain.ts";
import { fakeServer } from "../transport/fake-server.ts";
import { reason } from "./support.ts";

const url = "ws://127.0.0.1:8000/rpc";

/** A scripted engine that records every call it is sent, by method. */
const recording = () => {
    const calls: Array<{ readonly method: string; readonly params: unknown }> = [];
    /** Records the call, and answers it. */
    const answer =
        (value: unknown) => (call: { readonly method: string; readonly params: unknown }) =>
            Effect.sync(() => {
                calls.push({ method: call.method, params: call.params });
                return value;
            });
    const engine = TestTransport.layer({
        script: {
            signin: answer("signed.in.token"),
            signup: answer("signed.up.token"),
            authenticate: answer(null),
            use: answer(null),
        },
    });
    return { calls, engine };
};

/** The text of each secret in what the server received, so a test can compare it. */
const revealed = (value: unknown): unknown => {
    if (Redacted.isRedacted(value)) return Redacted.value(value);
    if (Array.isArray(value)) return value.map(revealed);
    if (value !== null && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, revealed(v)]));
    }
    return value;
};

const methods = (calls: ReadonlyArray<{ readonly method: string }>) =>
    calls.map((call) => call.method).filter((method) => method !== "version");

describe("names, secrets and tokens", () => {
    test("signin and signup take a plain password and a plain key", async () => {
        const { calls, engine } = recording();
        await using db = await Facade.SurrealClient.connect({ engine });
        const tokens = await db.signin({ username: "root", password: "secret" });
        await db.signup({ access: "user", key: "a-key", namespace: "app", database: "app" });
        expect(Facade.reveal(tokens.access)).toBe("signed.in.token");
        expect(String(tokens.access)).not.toContain("signed.in.token");
        const [signin, signup] = calls.map((call) => revealed(call.params));
        expect(JSON.stringify(signin)).toContain("secret");
        expect(JSON.stringify(signup)).toContain("a-key");
        expect(methods(calls)).toEqual(["signin", "signup"]);
    });

    test("a password the caller gave as Redacted is sent the same", async () => {
        const plain = recording();
        const sealed = recording();
        await using a = await Facade.SurrealClient.connect({ engine: plain.engine });
        await using b = await Facade.SurrealClient.connect({ engine: sealed.engine });
        await a.signin({ username: "root", password: "secret" });
        await b.signin({ username: "root", password: Redacted.make("secret") });
        expect(revealed(plain.calls[0]?.params)).toEqual(revealed(sealed.calls[0]?.params));
    });

    test("authenticate takes a plain token, and use plain names", async () => {
        const { calls, engine } = recording();
        await using db = await Facade.SurrealClient.connect({ engine });
        await db.authenticate("an.access.token");
        await db.use({ namespace: "app", database: "main" });
        expect(methods(calls)).toEqual(["authenticate", "use"]);
        expect(JSON.stringify(revealed(calls[0]?.params))).toContain("an.access.token");
        expect(String(await db.namespace())).toBe("app");
        expect(String(await db.database())).toBe("main");
    });

    test("plain credentials given to connect sign the session in", async () => {
        const { calls, engine } = recording();
        await using db = await Facade.SurrealClient.connect({
            engine,
            namespace: "app",
            database: "main",
            auth: { username: "root", password: "secret" },
        });
        expect(methods(calls)).toContain("signin");
        const signin = calls.find((call) => call.method === "signin");
        expect(JSON.stringify(revealed(signin?.params))).toContain("secret");
        expect(Facade.reveal((await db.accessToken()) ?? Redacted.make(""))).toBe(
            "signed.in.token",
        );
    });

    test("a plain token given to connect authenticates the session", async () => {
        const { calls, engine } = recording();
        await using _db = await Facade.SurrealClient.connect({ engine, auth: "an.access.token" });
        expect(methods(calls)).toEqual(["authenticate"]);
        expect(JSON.stringify(revealed(calls[0]?.params))).toContain("an.access.token");
    });

    test("a credentials provider may give plain credentials or a plain token", async () => {
        const byCredentials = recording();
        const byToken = recording();
        await using _a = await Facade.SurrealClient.connect({
            engine: byCredentials.engine,
            auth: async () => ({ username: "root", password: "secret" }),
        });
        await using _b = await Facade.SurrealClient.connect({
            engine: byToken.engine,
            auth: () => "an.access.token",
        });
        expect(methods(byCredentials.calls)).toEqual(["signin"]);
        expect(JSON.stringify(revealed(byCredentials.calls[0]?.params))).toContain("secret");
        expect(methods(byToken.calls)).toEqual(["authenticate"]);
    });

    test("the core's Auth passes through as it is", async () => {
        const byToken = recording();
        const byProvider = recording();
        await using _a = await Facade.SurrealClient.connect({
            engine: byToken.engine,
            auth: Auth.token(AccessToken(Redacted.make("an.access.token"))),
        });
        await using _b = await Facade.SurrealClient.connect({
            engine: byProvider.engine,
            auth: Auth.provider(
                Effect.succeed({ username: "root", password: Redacted.make("secret") }),
            ),
        });
        expect(methods(byToken.calls)).toEqual(["authenticate"]);
        expect(JSON.stringify(revealed(byToken.calls[0]?.params))).toContain("an.access.token");
        expect(methods(byProvider.calls)).toEqual(["signin"]);
        expect(JSON.stringify(revealed(byProvider.calls[0]?.params))).toContain("secret");
    });

    test("credentials whose fields are getters of a class are read by name", async () => {
        class Login {
            get username() {
                return "root";
            }
            get password() {
                return "secret";
            }
        }
        const { calls, engine } = recording();
        await using db = await Facade.SurrealClient.connect({ engine });
        await db.signin(new Login());
        const sent = JSON.stringify(revealed(calls[0]?.params));
        expect(sent).toContain("root");
        expect(sent).toContain("secret");
    });

    test("a provider's throw fails the start with SurrealAuthResolverError", async () => {
        const { engine } = recording();
        const failure = await reason(
            Facade.SurrealClient.connect({
                engine,
                auth: () => {
                    throw new Error("no credentials");
                },
            }),
        );
        expect(failure).toBeInstanceOf(Facade.SurrealAuthResolverError);
    });
});

describe("reconnect options", () => {
    const refused = () => fakeServer({ sockets: () => "refuse" });
    const quick = { retryDelay: 1, retryDelayMax: 2 } as const;
    /** How many attempts the start made before it failed. Each attempt may dial more than once. */
    const attemptsOf = (failure: unknown): number => {
        if (!(failure instanceof SurrealConnectError)) throw new Error("not a connect failure");
        return failure.attempts;
    };

    test("attempts: n makes n attempts after the first, as 2.2.2 counted them", async () => {
        const server = refused();
        const failure = await reason(
            Facade.SurrealClient.connect(url, {
                reconnect: { ...quick, attempts: 2 },
                transport: { dial: server.dial },
            }),
        );
        expect(attemptsOf(failure)).toBe(3);
    });

    for (const reconnect of [false, { enabled: false }, { attempts: 0 }] as const) {
        test(`${JSON.stringify(reconnect)} makes the first attempt only`, async () => {
            const server = refused();
            const failure = await reason(
                Facade.SurrealClient.connect(url, {
                    reconnect,
                    transport: { dial: server.dial },
                }),
            );
            expect(attemptsOf(failure)).toBe(1);
        });
    }

    test("catch is told each failure, and false stops the attempts", async () => {
        const server = refused();
        const told: Array<unknown> = [];
        const failure = await reason(
            Facade.SurrealClient.connect(url, {
                reconnect: {
                    ...quick,
                    catch: (error) => {
                        told.push(error);
                        return told.length < 2;
                    },
                },
                transport: { dial: server.dial },
            }),
        );
        expect(attemptsOf(failure)).toBe(2);
        expect(told.length).toBe(2);
        expect(told.every((error) => error instanceof SurrealConnectError)).toBe(true);
    });
});

/**
 * The waits, in milliseconds, between the attempts a schedule allows, under the test clock. Each
 * attempt fails at once, so the waits are the schedule's own.
 */
const waits = (schedule: Schedule.Schedule<unknown, unknown>): Promise<ReadonlyArray<number>> =>
    Effect.runPromise(
        Effect.provide(
            Effect.gen(function* () {
                const times: Array<number> = [];
                const attempt = Effect.flatMap(Clock.currentTimeMillis, (now) => {
                    times.push(now);
                    return Effect.fail(undefined);
                });
                const fiber = yield* Effect.forkChild(Effect.retry(attempt, schedule));
                for (let step = 0; step < 12; step++) yield* TestClock.adjust("25 seconds");
                yield* Fiber.interrupt(fiber);
                return times.slice(1).map((time, index) => Math.round(time - (times[index] ?? 0)));
            }),
            TestClock.layer(),
        ),
    );

/** A schedule the facade made, read with no input but `undefined`, which it never reads. */
const anyInput = (schedule: object | undefined): Schedule.Schedule<unknown, unknown> => {
    if (schedule === undefined) throw new Error("no schedule");
    return schedule as Schedule.Schedule<unknown, unknown>; // type assertion: the facade's schedules read no field of their input but `catch`'s, which these do not set
};

describe("resendPending, in the reconnect options", () => {
    const quick = { retryDelay: 1, retryDelayMax: 2, retryDelayJitter: 0 } as const;
    /** Waits, on the real clock, until `ready` holds. */
    const until = async (ready: () => boolean): Promise<void> => {
        for (let tries = 0; tries < 2500 && !ready(); tries++) {
            await new Promise((resolve) => setTimeout(resolve, 2));
        }
        if (!ready()) throw new Error("timed out");
    };
    const ok = (result: unknown) => [{ status: "OK", time: "1ms", result }];

    test("true writes a call again after the connection drops, and resolves with that answer", async () => {
        const server = fakeServer({ version: "surrealdb-3.0.0" });
        await using db = await Facade.SurrealClient.connect(url, {
            reconnect: { ...quick, resendPending: true },
            transport: { dial: server.dial },
        });
        // A builder sends its call when it is first awaited: `then` starts it.
        const answer = db.query("CREATE x").then((results) => results);
        await until(() => server.pending("query").length === 1);
        server.sockets[0]?.emit("close", { code: 1006 });
        await until(() => server.pending("query").length === 2);
        const [, again] = server.pending("query");
        if (again === undefined) throw new Error("not written again");
        server.result(again, ok(["created"]));
        expect(await answer).toEqual([["created"]]);
    });

    test("left out, a call written before the connection drops rejects as terminated", async () => {
        const server = fakeServer({ version: "surrealdb-3.0.0" });
        await using db = await Facade.SurrealClient.connect(url, {
            reconnect: quick,
            transport: { dial: server.dial },
        });
        const answer = reason(db.query("CREATE x"));
        await until(() => server.pending("query").length === 1);
        server.sockets[0]?.emit("close", { code: 1006 });
        expect(await answer).toBeInstanceOf(SurrealCallTerminatedError);
        expect(server.received.filter((request) => request.method === "query")).toHaveLength(1);
    });
});

describe("the waits, as 2.2.2 made them", () => {
    test("reconnect options: from retryDelay × multiplier, doubling, capped, without a limit", async () => {
        // Twelve steps of 25 seconds: the waits fill them, and no limit ends them.
        const unlimited = await waits(anyInput(reconnectOf({ retryDelayJitter: 0 })));
        expect(unlimited.slice(0, 6)).toEqual([2000, 4000, 8000, 16000, 20000, 20000]);
        expect(unlimited.length).toBeGreaterThan(12);
        expect(unlimited.every((wait) => wait <= 20_000)).toBe(true);
        expect(
            await waits(
                anyInput(reconnectOf({ retryDelay: 500, retryDelayJitter: 0, attempts: 3 })),
            ),
        ).toEqual([1000, 2000, 4000]);
    });

    test("reconnect options left out keep 2.2.2's jitter of a tenth either way", async () => {
        const bases = [2000, 4000, 8000, 16000, 20000];
        const measured = await waits(anyInput(reconnectOf({})));
        for (const [index, base] of bases.entries()) {
            expect(measured[index]).toBeGreaterThanOrEqual(base * 0.9 - 1);
            expect(measured[index]).toBeLessThanOrEqual(Math.min(base * 1.1 + 1, 20_000));
        }
    });

    test("retry options: 2.2.2's five attempts after the first, from 200 ms, capped at two seconds", async () => {
        expect(await waits(anyInput(retryConflictsOf({ retryDelayJitter: 0 })))).toEqual([
            200, 400, 800, 1600, 2000,
        ]);
        expect((await waits(anyInput(retryConflictsOf(true)))).length).toBe(5);
    });

    test("an attempts of zero or less, but -1, allows none, as 2.2.2 counted it", async () => {
        expect(retryConflictsOf({ attempts: 0 })).toBeUndefined();
        expect(retryConflictsOf({ attempts: -5 })).toBeUndefined();
        expect(retryConflictsOf(false)).toBeUndefined();
        expect(retryConflictsOf({ enabled: false })).toBeUndefined();
        expect(await waits(anyInput(reconnectOf({ attempts: -5 })))).toEqual([]);
    });
});

describe("transactions repeated after a conflict", () => {
    const conflict = {
        status: "ERR",
        time: "1µs",
        result: "conflict",
        kind: "Query",
        details: { kind: "TransactionConflict" },
    };
    const ok = (result: unknown) => ({ status: "OK", time: "1µs", result });
    /** A server whose batch conflicts the first `conflicts` times it is sent. */
    const conflicting = (conflicts: number) => {
        let sent = 0;
        const layer = Surreal.layer().pipe(
            Layer.provideMerge(
                TestTransport.layer({
                    script: {
                        query: () =>
                            Effect.sync(() => {
                                sent += 1;
                                return sent <= conflicts
                                    ? [ok(null), conflict, ok(null)]
                                    : [ok(null), ok("done"), ok(null)];
                            }),
                    },
                }),
            ),
        );
        return { layer, sent: () => sent };
    };

    test("retryConflicts: true repeats the batch, as 2.2.2's retry: true did", async () => {
        const server = conflicting(1);
        await using db = await Facade.SurrealClient.connect(server.layer);
        expect(await db.transaction(["UPDATE a"], { retryConflicts: true })).toEqual(["done"]);
        expect(server.sent()).toBe(2);
    });

    test("retry options limit the attempts, and the last conflict is the failure", async () => {
        const server = conflicting(3);
        await using db = await Facade.SurrealClient.connect(server.layer);
        const failure = await reason(
            db.transaction(["UPDATE a"], { retryConflicts: { attempts: 1, retryDelay: 1 } }),
        );
        expect(failure).toBeInstanceOf(SurrealQueryError);
        expect(Facade.isTransactionConflict(failure as TransactionConflict)).toBe(true); // type assertion: the guard is asked of what the batch rejected with
        expect(server.sent()).toBe(2);
    });

    test("without retryConflicts, or with false, a conflict is the failure, sent once", async () => {
        for (const options of [undefined, { retryConflicts: false }] as const) {
            const server = conflicting(1);
            await using db = await Facade.SurrealClient.connect(server.layer);
            expect(await reason(db.transaction(["UPDATE a"], options))).toBeInstanceOf(
                SurrealQueryError,
            );
            expect(server.sent()).toBe(1);
        }
    });
});

describe("expr", () => {
    test("resolves with the query of an expression", async () => {
        const where = await Facade.expr(Facade.and(Facade.eq("age", 36), Facade.gt("score", 10)));
        expect(where).toBeInstanceOf(BoundQuery);
        expect(where.query).toContain("age = $");
        expect(Object.values(where.bindings)).toEqual([36, 10]);
    });

    test("rejects with SurrealExpressionError for an expression that cannot be written", async () => {
        const broken = {
            toSQL: () => {
                throw new Error("broken");
            },
        };
        expect(await reason(Facade.expr(broken))).toBeInstanceOf(SurrealExpressionError);
    });

    test("a query given expr's Promise, not its query, is refused before it is sent, as its type is", async () => {
        const sent: Array<unknown> = [];
        const engine = TestTransport.layer({
            script: {
                query: (call) =>
                    Effect.sync(() => {
                        sent.push(call.params);
                        return [];
                    }),
            },
        });
        await using db = await Facade.SurrealClient.connect({ engine });
        const where = Facade.expr(Facade.eq("age", 36));
        // @ts-expect-error a Promise is awaited before it is a binding of surql
        const query = Facade.surql`SELECT * FROM person WHERE ${where}`;
        const failure = await reason(db.query(query));
        expect(failure).toBeInstanceOf(SurrealEncodeError);
        expect(sent).toEqual([]);
    });
});

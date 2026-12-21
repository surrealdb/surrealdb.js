/**
 * The facade takes plain values: a string for each name, password, key and token, 2.2.2's
 * reconnect options, and a synchronous `expr`. Each is converted before the core sees it, so what
 * the server receives is what it receives from the core's own values.
 */

import { describe, expect, test } from "bun:test";
import { BoundQuery, SurrealConnectError, SurrealExpressionError } from "@surrealdb/effect";
import * as Facade from "@surrealdb/effect/promise";
import * as TestTransport from "@surrealdb/effect/testing";
import { Effect, Redacted } from "effect";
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
});

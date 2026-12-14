/**
 * What a sign-in with an access method sends, as 2.2.2's `build-rpc-auth.ts` sends it: a system
 * user through an access method (`AccessSystemAuth`) and a bearer key (`AccessBearerAuth`). The
 * caller's sign-in and the restore's read the same parameters. And `refresh`, 2.2.2's
 * `authenticate(tokens)`: what it sends, what the session holds after it, and that a server
 * before 3.0 is sent nothing.
 */

import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import {
    AccessName,
    AccessToken,
    Database,
    Namespace,
    RefreshToken,
} from "../../../../sdk/src/Brand.ts";
import { signinParams } from "../../../../sdk/src/internal/sessions.ts";
import { Auth, type Credentials, type ProvidedAuth } from "../../../../sdk/src/Session.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { inspect } from "../../runtime/suites/inspect.ts";
import { scripted } from "./scripted.ts";

const cases: ReadonlyArray<readonly [string, Credentials, Record<string, unknown>]> = [
    [
        "a system user through an access method",
        {
            username: "user",
            password: Redacted.make("secret"),
            access: AccessName("staff"),
            namespace: Namespace("ns"),
            database: Database("db"),
        },
        { user: "user", pass: "secret", ac: "staff", ns: "ns", db: "db" },
    ],
    [
        "a bearer key",
        {
            access: AccessName("api"),
            key: Redacted.make("surreal-bearer-id-secret"),
            namespace: Namespace("ns"),
            database: Database("db"),
        },
        { ac: "api", key: "surreal-bearer-id-secret", ns: "ns", db: "db" },
    ],
    [
        "a bearer key at the root",
        { access: AccessName("api"), key: Redacted.make("k") },
        { ac: "api", key: "k" },
    ],
];

describe("a sign-in with an access method", () => {
    for (const [name, credentials, sent] of cases) {
        test(`${name} sends what 2.2.2 sends, from signin and from the restore`, async () => {
            const script = scripted((call) =>
                Effect.succeed(call.method === "signin" ? "token" : null),
            );
            const exit = await Effect.runPromiseExit(
                Effect.provide(
                    Effect.flatMap(Surreal, (db) => db.signin(credentials)),
                    Surreal.layer().pipe(
                        Layer.provide(Layer.succeed(SurrealTransport, script.transport)),
                    ),
                ),
            );
            expect(Exit.isSuccess(exit)).toBe(true);
            expect(script.calls.find((call) => call.method === "signin")?.params).toEqual([sent]);
            expect(signinParams(credentials)).toEqual(sent);
        });
    }

    test("a bearer key does not print", () => {
        const credentials: Credentials = { access: AccessName("api"), key: Redacted.make("k-1") };
        expect(JSON.stringify(credentials)).not.toContain("k-1");
        expect(inspect(credentials)).not.toContain("k-1");
    });
});

const pair = {
    access: AccessToken(Redacted.make("a-1")),
    refresh: RefreshToken(Redacted.make("r-1")),
};

const refreshed = (supported: boolean) => {
    const script = scripted((call) =>
        Effect.succeed(
            call.method === "refresh"
                ? { access: "a-2", refresh: "r-2" }
                : call.method === "version"
                  ? "surrealdb-2.3.7"
                  : null,
        ),
    );
    const transport = { ...script.transport, supports: () => supported };
    const run = Effect.runPromiseExit(
        Effect.provide(
            Effect.flatMap(Surreal, (db) =>
                Effect.gen(function* () {
                    const tokens = yield* db.refresh(pair);
                    return { tokens, held: yield* db.tokens.current };
                }),
            ),
            Surreal.layer().pipe(Layer.provide(Layer.succeed(SurrealTransport, transport))),
        ),
    );
    return { script, run };
};

const shown = (
    tokens:
        | { readonly access: AccessToken; readonly refresh?: RefreshToken | undefined }
        | undefined,
) =>
    tokens === undefined
        ? undefined
        : [Redacted.value(tokens.access), tokens.refresh && Redacted.value(tokens.refresh)];

describe("refresh, 2.2.2's authenticate(tokens)", () => {
    test("sends the pair, answers the new tokens, and the session holds them", async () => {
        const { script, run } = refreshed(true);
        const exit = await run;
        if (!Exit.isSuccess(exit)) throw new Error(String(exit.cause));
        expect(script.calls.find((call) => call.method === "refresh")?.params).toEqual([
            { access: "a-1", refresh: "r-1" },
        ]);
        expect(shown(exit.value.tokens)).toEqual(["a-2", "r-2"]);
        expect(shown(exit.value.held)).toEqual(["a-2", "r-2"]);
    });

    test("on a server before 3.0 it fails with the version, and sends no refresh", async () => {
        const { script, run } = refreshed(false);
        const exit = await run;
        expect(Exit.isFailure(exit) ? Exit.findErrorOption(exit) : undefined).toMatchObject({
            value: { _tag: "SurrealUnsupportedFeatureError", feature: "refresh-tokens" },
        });
        expect(script.calls.map((call) => call.method)).not.toContain("refresh");
    });
});

/** A client started with a provider that gives `provided`: the calls of its start. */
const startedWith = async (provided: ProvidedAuth) => {
    const script = scripted((call) => Effect.succeed(call.method === "signin" ? "token" : null));
    const exit = await Effect.runPromiseExit(
        Effect.provide(
            Effect.flatMap(Surreal, (db) => db.accessToken),
            Surreal.layer({ auth: Auth.provider(Effect.succeed(provided)) }).pipe(
                Layer.provide(Layer.succeed(SurrealTransport, script.transport)),
            ),
        ),
    );
    if (!Exit.isSuccess(exit)) throw new Error(String(exit.cause));
    return {
        calls: script.calls.map((call) => [call.method, call.params]),
        token: exit.value === undefined ? undefined : Redacted.value(exit.value),
    };
};

describe("what a provider gives, 2.2.2's ProvidedAuth", () => {
    test("a token is authenticated with as it is, and is the session's", async () => {
        expect(await startedWith(AccessToken(Redacted.make("given")))).toEqual({
            calls: [["authenticate", ["given"]]],
            token: "given",
        });
    });

    test("undefined, 2.2.2's null, is no authentication: nothing is sent", async () => {
        expect(await startedWith(undefined)).toEqual({ calls: [], token: undefined });
    });

    test("credentials are signed in with, as before", async () => {
        expect(await startedWith({ username: "root", password: Redacted.make("secret") })).toEqual({
            calls: [["signin", [{ user: "root", pass: "secret" }]]],
            token: "token",
        });
    });
});

/**
 * The port of 2.2.2's `unit/auth/connect-authentication.test.ts`: what a credentials provider may
 * give when the client starts, over the scripted transport. A provider is `Auth.provider` of an
 * `Effect`; a static value is `Auth.provider(Effect.succeed(value))`, and an asynchronous one an
 * `Effect` that waits. What a provider may not give at all does not compile
 * (`typecheck/client/access-auth.ts`), so 2.2.2's "returning something unusable" is a type test.
 */

import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { AccessName, AccessToken, Database, Namespace } from "../../../../sdk/src/Brand.ts";
import { SurrealAuthResolverError } from "../../../../sdk/src/errors.ts";
import { Auth, type ProvidedAuth } from "../../../../sdk/src/Session.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { inspect } from "../../runtime/suites/inspect.ts";
import { ok, scripted } from "./scripted.ts";

/** Starts a client whose provider is `provider`, runs two queries, and gives what was sent. */
const start = async (provider: Effect.Effect<ProvidedAuth, SurrealAuthResolverError>) => {
    const script = scripted((call) =>
        Effect.succeed(
            call.method === "signin" ? "issued" : call.method === "query" ? [ok(1)] : null,
        ),
    );
    const exit = await Effect.runPromiseExit(
        Effect.provide(
            Effect.flatMap(Surreal, (db) =>
                Effect.andThen(
                    Effect.andThen(db.query("RETURN 1"), db.query("RETURN 2")),
                    db.accessToken,
                ),
            ),
            Surreal.layer({ auth: Auth.provider(provider) }).pipe(
                Layer.provide(Layer.succeed(SurrealTransport, script.transport)),
            ),
        ),
    );
    return {
        exit,
        sent: script.calls
            .filter((call) => call.method !== "query")
            .map((call) => [call.method, call.params]),
    };
};

const ns = Namespace("test");
const db = Database("test");

describe("providers returning any authentication", () => {
    test("a provider may give record access details", async () => {
        const { sent } = await start(
            Effect.succeed({
                access: AccessName("user"),
                namespace: ns,
                database: db,
                variables: { email: "a@example.com" },
            }),
        );
        expect(sent).toEqual([
            ["signin", [{ email: "a@example.com", ac: "user", ns: "test", db: "test" }]],
        ]);
    });

    test("a provider may give a bearer access key", async () => {
        const { sent } = await start(
            Effect.succeed({
                access: AccessName("api"),
                key: Redacted.make("k"),
                namespace: ns,
                database: db,
            }),
        );
        expect(sent).toEqual([["signin", [{ ac: "api", key: "k", ns: "test", db: "test" }]]]);
    });

    test("a provider may give a system user signing in through an access method", async () => {
        const { sent } = await start(
            Effect.succeed({
                username: "root",
                password: Redacted.make("secret"),
                access: AccessName("staff"),
            }),
        );
        expect(sent).toEqual([["signin", [{ user: "root", pass: "secret", ac: "staff" }]]]);
    });

    test("a provider may wait, and give a token", async () => {
        const { exit, sent } = await start(
            Effect.as(Effect.yieldNow, AccessToken(Redacted.make("given"))),
        );
        expect(sent).toEqual([["authenticate", ["given"]]]);
        const token = Exit.isSuccess(exit) ? exit.value : undefined;
        expect(token === undefined ? undefined : Redacted.value(token)).toBe("given");
    });

    test("the provider is not asked again for requests", async () => {
        let asked = 0;
        await start(
            Effect.sync(() => {
                asked += 1;
                return { username: "root", password: Redacted.make("secret") };
            }),
        );
        expect(asked).toBe(1);
    });

    test("a provider that fails fails the start with its typed error, and sends nothing", async () => {
        const failure = new SurrealAuthResolverError({ cause: "vault sealed" });
        const { exit, sent } = await start(Effect.fail(failure));
        expect(Exit.isFailure(exit) ? Exit.findErrorOption(exit) : undefined).toMatchObject({
            value: failure,
        });
        expect(sent).toEqual([]);
    });

    test("what a provider gave is never in the error of a refused sign-in", async () => {
        const script = scripted((call) =>
            call.method === "signin" ? Effect.succeed({ nothing: "here" }) : Effect.succeed(null),
        );
        const exit = await Effect.runPromiseExit(
            Effect.provide(
                Effect.asVoid(Surreal),
                Surreal.layer({
                    auth: Auth.provider(
                        Effect.succeed({ username: "root", password: Redacted.make("s3cr3t") }),
                    ),
                }).pipe(Layer.provide(Layer.succeed(SurrealTransport, script.transport))),
            ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(JSON.stringify(exit)).not.toContain("s3cr3t");
        expect(inspect(exit)).not.toContain("s3cr3t");
    });
});

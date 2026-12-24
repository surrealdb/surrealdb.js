/**
 * Members of a session that only a test against a server exercised before: `revoke()` on a
 * session that holds no refresh token (2.2.2's `SurrealSession#revoke`, which throws there):
 * nothing is sent, and the call succeeds; `signup`, which answers `Redacted` tokens; and `unset`,
 * which drops the variable from the session once the server has answered.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import { AccessName, Database, Namespace } from "../../../../sdk/src/Brand.ts";
import type { Route } from "../../../../sdk/src/Route.ts";
import { type SessionParts, session, stateOf } from "../../../../sdk/src/Session.ts";
import type { Call } from "../../../../sdk/src/transport/Transport.ts";
import { scripted } from "../client/scripted.ts";

const parts: SessionParts = {
    transaction: () => Effect.die("not under test"),
    withTransaction: () => Effect.die("not under test"),
    live: () => Effect.die("not under test"),
    liveOf: () => Effect.die("not under test"),
};

const sessionAnswering = (method: string, value: unknown) => {
    const script = scripted((call: Call) => Effect.succeed(call.method === method ? value : null));
    const route: Route = {
        transport: script.transport,
        session: undefined,
        transaction: undefined,
        admit: Effect.void,
    };
    const db = session(route, stateOf(undefined), parts, () => Effect.die("not under test"));
    return { db, calls: script.calls };
};

describe("revoke with no refresh token", () => {
    test("sends nothing and succeeds, after a sign-in that gave an access token alone", async () => {
        const { db, calls } = sessionAnswering("signin", "only-access");
        const exit = await Effect.runPromiseExit(
            Effect.andThen(
                db.signin({ username: "root", password: Redacted.make("secret") }),
                db.revoke(),
            ),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(calls.map((call) => call.method)).toEqual(["signin"]);
    });
});

describe("signup and unset", () => {
    test("signup sends the record access and answers its tokens, redacted", async () => {
        const { db, calls } = sessionAnswering("signup", { access: "a-1", refresh: "r-1" });
        const tokens = await Effect.runPromise(
            db.signup({
                access: AccessName("account"),
                namespace: Namespace("app"),
                database: Database("main"),
                variables: { email: "ada@example.com" },
            }),
        );
        expect(calls.map((call) => [call.method, call.params])).toEqual([
            ["signup", [{ email: "ada@example.com", ac: "account", ns: "app", db: "main" }]],
        ]);
        expect(Redacted.isRedacted(tokens.access)).toBe(true);
        expect(Redacted.value(tokens.access)).toBe("a-1");
        expect(tokens.refresh === undefined ? undefined : Redacted.value(tokens.refresh)).toBe(
            "r-1",
        );
    });

    test("unset sends the name and drops the variable once the server has answered", async () => {
        const { db, calls } = sessionAnswering("let", null);
        const variables = await Effect.runPromise(
            Effect.gen(function* () {
                yield* db.set("greeting", "hello");
                yield* db.set("kept", 1);
                yield* db.unset("greeting");
                return yield* db.variables;
            }),
        );
        expect(calls.map((call) => [call.method, call.params])).toEqual([
            ["let", ["greeting", "hello"]],
            ["let", ["kept", 1]],
            ["unset", ["greeting"]],
        ]);
        expect(variables).toEqual({ kept: 1 });
    });
});

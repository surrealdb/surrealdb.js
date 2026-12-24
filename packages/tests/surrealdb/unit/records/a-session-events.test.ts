/**
 * `SessionEvents` of 2.2.2 as a session's `tokens` and `using`: each gives the value now, then
 * each time it differs from the last it gave, and `current` reads the value as it is. A change of
 * the refresh token alone, or of the database alone, is a change; the same value again is not.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { Database, Namespace } from "../../../../sdk/src/Brand.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { type Call, SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { scripted } from "../client/scripted.ts";

const root = { username: "root", password: Redacted.make("secret") };

/** A server whose every sign-in gives the same access token and a new refresh token. */
const answering = () => {
    let signins = 0;
    return (call: Call) =>
        Effect.sync(() => {
            if (call.method === "signin") {
                signins += 1;
                return { access: "access", refresh: `refresh-${signins}` };
            }
            return call.method === "use"
                ? { namespace: call.params[0] ?? "main", database: call.params[1] ?? "main" }
                : null;
        });
};

const using = <A, E>(program: (db: Surreal["Service"]) => Effect.Effect<A, E, Scope.Scope>) => {
    const script = scripted(answering());
    return Effect.runPromiseExit(
        Effect.provide(
            Effect.scoped(Effect.flatMap(Surreal, program)),
            Surreal.layer().pipe(Layer.provide(Layer.succeed(SurrealTransport, script.transport))),
        ),
    );
};

const value = <A, E>(exit: Exit.Exit<A, E>): A => {
    if (Exit.isSuccess(exit)) return exit.value;
    throw new Error(Cause.pretty(exit.cause));
};

/** Lets the watching fiber read what is waiting for it. */
const settle = Effect.gen(function* () {
    for (let turn = 0; turn < 16; turn++) yield* Effect.yieldNow;
});

describe("a session's tokens and using, watched", () => {
    test("a new refresh token with the same access token is a change of the tokens", async () => {
        const seen = value(
            await using((db) =>
                Effect.gen(function* () {
                    const all: Array<unknown> = [];
                    const watching = yield* Effect.forkScoped(
                        Stream.runForEach(db.tokens.changes, (tokens) =>
                            Effect.sync(() => {
                                all.push(
                                    tokens === undefined
                                        ? undefined
                                        : tokens.refresh && Redacted.value(tokens.refresh),
                                );
                            }),
                        ),
                    );
                    yield* settle;
                    yield* db.signin(root);
                    yield* settle;
                    yield* db.signin(root);
                    yield* settle;
                    yield* Fiber.interrupt(watching);
                    return all;
                }),
            ),
        );
        expect(seen).toEqual([undefined, "refresh-1", "refresh-2"]);
    });

    test("using gives a new database as a change, the same selection once, and current as it is", async () => {
        const seen = value(
            await using((db) =>
                Effect.gen(function* () {
                    const all: Array<unknown> = [];
                    const watching = yield* Effect.forkScoped(
                        Stream.runForEach(db.using.changes, (selection) =>
                            Effect.sync(() => {
                                all.push(selection);
                            }),
                        ),
                    );
                    yield* settle;
                    yield* db.use({});
                    yield* settle;
                    yield* db.use({});
                    yield* settle;
                    yield* db.use({ namespace: Namespace("main"), database: Database("two") });
                    yield* settle;
                    yield* Fiber.interrupt(watching);
                    return { all, now: yield* db.using.current };
                }),
            ),
        );
        expect(seen.all).toEqual([
            { namespace: undefined, database: undefined },
            { namespace: Namespace("main"), database: Database("main") },
            { namespace: Namespace("main"), database: Database("two") },
        ]);
        expect(seen.now).toEqual({ namespace: Namespace("main"), database: Database("two") });
    });
});

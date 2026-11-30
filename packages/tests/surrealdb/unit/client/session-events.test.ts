/**
 * 2.2.2's `auth` and `using` events, as 3.0 has them (ruling 4): a session's `tokens` and `using`
 * are read-only values that can be watched, read from what the transport holds of the session
 * (N03). Behaviour over time, so a run-time test over a scripted transport.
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
import { scripted } from "./scripted.ts";

const root = { username: "root", password: Redacted.make("secret") };

const answers = (call: Call) =>
    Effect.succeed(
        call.method === "signin"
            ? { access: `access-${String(call.params.length)}`, refresh: "refresh-1" }
            : call.method === "use"
              ? { namespace: call.params[0] ?? "main", database: call.params[1] ?? "main" }
              : null,
    );

const using = <A, E>(program: (db: Surreal["Service"]) => Effect.Effect<A, E, Scope.Scope>) => {
    const script = scripted(answers);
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

describe("tokens and using, watched (ruling 4)", () => {
    test("tokens gives none, then the sign-in's, then none after invalidate, each once", async () => {
        const seen = value(
            await using((db) =>
                Effect.gen(function* () {
                    const watching = yield* Effect.forkScoped(
                        Stream.runCollect(Stream.take(db.tokens.changes, 3)),
                    );
                    yield* Effect.yieldNow;
                    yield* db.signin(root);
                    // A call that changes nothing of the tokens is not a change of them.
                    yield* db.set("who", "ada");
                    yield* db.invalidate;
                    const all = yield* Fiber.join(watching);
                    return {
                        all: [...all].map((tokens) =>
                            tokens === undefined
                                ? undefined
                                : [
                                      Redacted.value(tokens.access),
                                      tokens.refresh && Redacted.value(tokens.refresh),
                                  ],
                        ),
                        now: yield* db.tokens.current,
                    };
                }),
            ),
        );
        expect(seen.all).toEqual([undefined, ["access-1", "refresh-1"], undefined]);
        expect(seen.now).toBeUndefined();
    });

    test("using gives the selection now, then what the server answered each use selected", async () => {
        const seen = value(
            await using((db) =>
                Effect.gen(function* () {
                    const watching = yield* Effect.forkScoped(
                        Stream.runCollect(Stream.take(db.using.changes, 3)),
                    );
                    yield* Effect.yieldNow;
                    yield* db.use({});
                    yield* db.use({ namespace: Namespace("app"), database: Database("one") });
                    return [...(yield* Fiber.join(watching))];
                }),
            ),
        );
        expect(seen).toEqual([
            { namespace: undefined, database: undefined },
            { namespace: Namespace("main"), database: Database("main") },
            { namespace: Namespace("app"), database: Database("one") },
        ]);
    });
});

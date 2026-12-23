/**
 * Ported from 2.x `integration/sessions.test.ts`, over every target with `Capability.Sessions`.
 * A second session is `newSession`, in a scope: leaving the scope detaches it, which stands in
 * for 2.x's `closeSession` and `await using`. A session's state is not shown (decision 35), so
 * what 2.x read from `parameters` is read from the server with `RETURN`.
 */
import { expect } from "bun:test";
import { Surreal, Table } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { root, run, suite, Target } from "../harness.ts";
import { sessions } from "../server-version.ts";

/** A new session on the test's database. On a server it signs in, as a new session has no user. */
const fresh = Effect.gen(function* () {
    const db = yield* Surreal;
    const target = yield* Target;
    return yield* db.newSession({
        namespace: target.namespace,
        database: target.database,
        ...(target.server === undefined ? {} : { auth: root }),
    });
});

run(
    suite({
        name: "sessions",
        needs: ["sessions"],
        tests: [
            {
                name: "newSession() has nothing of the first session's variables",
                server: sessions,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.set("foo", "bar");
                    const session = yield* fresh;
                    expect(yield* db.query("RETURN $foo")).toStrictEqual(["bar"]);
                    const [foo] = yield* session.query("RETURN $foo");
                    expect(foo).toBeUndefined();
                }),
            },
            {
                name: "session isolation",
                server: sessions,
                run: Effect.gen(function* () {
                    const one = yield* fresh;
                    const two = yield* fresh;
                    yield* one.set("foo", "hello");
                    yield* two.set("foo", "world");
                    expect(yield* one.query("RETURN $foo")).toStrictEqual(["hello"]);
                    expect(yield* two.query("RETURN $foo")).toStrictEqual(["world"]);
                }),
            },
            {
                name: "leaving its scope detaches the session, and a call on it after fails",
                server: sessions,
                run: Effect.gen(function* () {
                    const scope = yield* Scope.make();
                    const session = yield* Scope.provide(fresh, scope);
                    expect(yield* session.query("RETURN 1")).toStrictEqual([1]);
                    yield* Scope.close(scope, Exit.void);
                    const after = yield* Effect.exit(session.query("RETURN 1"));
                    const error = Exit.findErrorOption(after);
                    expect(error._tag === "Some" && error.value._tag).toBe("SurrealUsageError");
                }),
            },
        ],
    }),
);

run(
    suite({
        name: "sessions and live queries",
        needs: ["sessions", "live"],
        tests: [
            {
                name: "leaving its scope ends the session's live queries, and the first session's carry on",
                server: sessions,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query("DEFINE TABLE watched SCHEMALESS");
                    const scope = yield* Scope.make();
                    const session = yield* Scope.provide(fresh, scope);
                    const watched = yield* Scope.provide(session.live(new Table("watched")), scope);
                    const reading = yield* Effect.forkChild(Stream.runDrain(watched.events));
                    const kept = yield* db.live(new Table("watched"));
                    yield* Scope.close(scope, Exit.void);
                    // The session's stream has ended; the first session's is still open.
                    expect((yield* Fiber.await(reading))._tag).toBe("Failure");
                    yield* db.create(new Table("watched"), { content: { n: 1 } });
                    const [event] = yield* Stream.runCollect(Stream.take(kept.events, 1));
                    expect(event?.action).toBe("CREATE");
                }),
            },
        ],
    }),
);

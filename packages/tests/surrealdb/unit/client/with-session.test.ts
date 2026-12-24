/**
 * `Surreal.withSession` (decision 14): a session of the connection as the `Surreal` service, over
 * a scripted transport. Its channels are proved in `typecheck/client/with-session.ts`. What a type
 * cannot show is here:
 *
 * - a program written against `Surreal` sends its calls on the session it was given, and on the
 *   connection's own again outside;
 * - what only the connection has is the connection's, the very members;
 * - one connection carries a session for each namespace, database and principal, and each
 *   program's calls reach its own.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import { Database, Namespace, type SessionId } from "../../../../sdk/src/Brand.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { Auth } from "../../../../sdk/src/Session.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import {
    type Call,
    SurrealTransport,
    type TransportShape,
} from "../../../../sdk/src/transport/Transport.ts";
import { ok, scripted } from "./scripted.ts";

// A session id is sealed: only a transport makes one. This test stands in for a transport.
const sessionIds = [
    "00000000-0000-4000-8000-000000000001",
    "00000000-0000-4000-8000-000000000002",
] as ReadonlyArray<string> as ReadonlyArray<SessionId>; // type assertion: a scripted transport's sessions

/** A sessions capability of the scripted transport's own connection: a new session each time. */
const attaching = (transport: TransportShape) => {
    let attached = 0;
    return Layer.succeed(Capability.Sessions, {
        capability: "sessions",
        connection: transport.connection,
        attach: Effect.suspend(() => {
            const id = sessionIds[attached];
            if (id === undefined) return Effect.die("the script has no more sessions");
            attached += 1;
            return Effect.as(
                Effect.orDie(transport.request({ method: "attach", params: [], session: id })),
                id,
            );
        }),
        detach: () => Effect.void,
    });
};

/** The session each statement ran on is its answer, so a program shows where its call went. */
const answer = (call: Call) =>
    Effect.succeed(
        call.method === "query"
            ? [ok(call.session ?? "own")]
            : call.method === "signin"
              ? "t"
              : null,
    );

/** Runs a program that needs `Surreal`, over a scripted transport that attaches sessions. */
const running = () => {
    const script = scripted(answer);
    const layer = Layer.merge(
        Surreal.layer({}).pipe(Layer.provide(Layer.succeed(SurrealTransport, script.transport))),
        attaching(script.transport),
    );
    const run = <A, E>(
        program: Effect.Effect<A, E, Surreal | Capability.Sessions | Scope.Scope>,
    ): Promise<A> =>
        Effect.runPromiseExit(Effect.provide(Effect.scoped(program), layer)).then((exit) => {
            if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
            return exit.value;
        });
    return { calls: script.calls, run };
};

/** Code of a library: it knows `Surreal`, and not which session it runs on. */
const asked = Effect.flatMap(Effect.service(Surreal), (surreal) => surreal.query("RETURN 1"));

describe("Surreal.withSession: a session as the Surreal service (decision 14)", () => {
    test("a program's calls go to the session it was given, and to the connection's own outside", async () => {
        const { calls, run } = running();
        const answers = await run(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const session = yield* db.newSession();
                const inside = yield* asked.pipe(Surreal.withSession(session));
                const outside = yield* asked;
                return { inside, outside };
            }),
        );
        expect(answers).toEqual({ inside: [sessionIds[0]], outside: ["own"] });
        expect(calls.filter((call) => call.method === "query").map((call) => call.session)).toEqual(
            [sessionIds[0], undefined],
        );
    });

    test("what only the connection has is the connection's, and neither object is changed", async () => {
        const { run } = running();
        const seen = await run(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const session = yield* db.newSession();
                const service = yield* Effect.service(Surreal).pipe(Surreal.withSession(session));
                return { db, session, service, after: yield* Surreal };
            }),
        );
        const { db, session, service, after } = seen;
        expect(service).not.toBe(db);
        expect(service).not.toBe(session);
        expect(after).toBe(db);
        expect(Object.isFrozen(service)).toBe(true);
        // The session's own members.
        expect(service.id).toBe(sessionIds[0]);
        expect(service.query).toBe(session.query);
        expect(service.use).toBe(session.use);
        expect(service.withTransaction).toBe(session.withTransaction);
        // The connection's own members.
        expect(service.newSession).toBe(db.newSession);
        expect(service.status).toBe(db.status);
        expect(service.version).toBe(db.version);
        expect(service.health).toBe(db.health);
        expect(service.supports).toBe(db.supports);
        expect(service.startup).toBe(db.startup);
        expect(service.export).toBe(db.export);
        expect(db.id).toBeUndefined();
    });

    test("the connection's own members are reached from inside, so a program can open another session", async () => {
        const { run } = running();
        const answers = await run(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const first = yield* db.newSession();
                return yield* Effect.gen(function* () {
                    const surreal = yield* Surreal;
                    const second = yield* surreal.newSession();
                    const nested = yield* asked.pipe(Surreal.withSession(second));
                    return { nested, around: yield* asked };
                }).pipe(Surreal.withSession(first));
            }),
        );
        expect(answers).toEqual({ nested: [sessionIds[1]], around: [sessionIds[0]] });
    });

    test("one connection carries a session for each namespace, database and principal", async () => {
        const { calls, run } = running();
        const tenants = [
            {
                namespace: Namespace("north"),
                database: Database("readings"),
                auth: Auth.provider(
                    Effect.succeed({ username: "reader", password: Redacted.make("first") }),
                ),
            },
            {
                namespace: Namespace("south"),
                database: Database("accounts"),
                auth: Auth.provider(
                    Effect.succeed({ username: "writer", password: Redacted.make("second") }),
                ),
            },
        ];
        const answers = await run(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const each: Array<unknown> = [];
                for (const tenant of tenants) {
                    const session = yield* db.newSession(tenant);
                    each.push(yield* asked.pipe(Surreal.withSession(session)));
                }
                each.push(yield* asked);
                return each;
            }),
        );
        expect(answers).toEqual([[sessionIds[0]], [sessionIds[1]], ["own"]]);
        expect(
            calls
                .filter((call) => call.method !== "attach")
                .map((call) => [call.method, call.session]),
        ).toEqual([
            ["use", sessionIds[0]],
            ["signin", sessionIds[0]],
            ["query", sessionIds[0]],
            ["use", sessionIds[1]],
            ["signin", sessionIds[1]],
            ["query", sessionIds[1]],
            ["query", undefined],
        ]);
        expect(calls.filter((call) => call.method === "use").map((call) => call.params)).toEqual([
            ["north", "readings"],
            ["south", "accounts"],
        ]);
    });
});

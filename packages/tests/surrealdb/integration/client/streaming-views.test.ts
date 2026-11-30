/**
 * Three cases of `packages/tests/surrealdb/integration/query/streaming-views.test.ts` of 2.2.2 not
 * ported to `streams.test.ts`, each by its 2.x name, over WebSocket against a real server, gated
 * before 3.3.0, which does not stream: `rows()` is `queryRows` and `statements()` is
 * `queryStatements`.
 *
 * Needs the `surreal` binary. Run from `packages/tests/surrealdb`:
 * `bun test ./integration/client/streaming-views.test.ts`.
 */
import { afterAll, beforeAll, describe, expect } from "bun:test";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import type * as Capability from "../../../../sdk/src/Capability.ts";
import { Auth, Database, Namespace, Surreal } from "../../../../sdk/src/index.ts";
import { startHookLimit } from "../limits.ts";
import { streaming, testOn } from "../server-version.ts";
import { type Server, start } from "./server.ts";

const RECORDS = 120;
const root = { username: "root", password: Redacted.make("root") } as const;
const test = testOn(streaming);

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

let database = 0;

/** Runs `body` on a client of a fresh database, seeded with the records. */
const seeded = <A, E>(
    body: (db: Surreal["Service"]) => Effect.Effect<A, E, Capability.Streaming>,
) => {
    database += 1;
    const name = `views${database}`;
    return Effect.runPromiseExit(
        Effect.scoped(
            Effect.provide(
                Effect.flatMap(Effect.service(Surreal), (db) =>
                    Effect.andThen(
                        db.query(
                            `DEFINE NAMESPACE IF NOT EXISTS views; USE NS views; DEFINE DATABASE IF NOT EXISTS ${name}; USE DB ${name}; FOR $n IN 1..=${RECORDS} { CREATE wide SET n = $n }`,
                        ),
                        body(db),
                    ),
                ),
                Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {
                    namespace: Namespace("views"),
                    database: Database(name),
                    auth: Auth.provider(Effect.succeed(root)),
                }),
            ),
        ),
    );
};

const value = <A, E>(exit: Exit.Exit<A, E>): A => {
    if (Exit.isSuccess(exit)) return exit.value;
    throw new Error(`the program failed: ${String(exit.cause)}`);
};

describe("rows() and statements() against the server (2.x streaming-views.test.ts)", () => {
    test("the first rows arrive while the query is still running", async () => {
        const times = value(
            await seeded((db) =>
                Effect.gen(function* () {
                    const started = yield* Clock.currentTimeMillis;
                    let first: number | undefined;
                    yield* Stream.runForEach(db.queryRows("SELECT * FROM wide; SLEEP 800ms;"), () =>
                        Effect.map(Clock.currentTimeMillis, (now) => {
                            first ??= now;
                        }),
                    );
                    const done = yield* Clock.currentTimeMillis;
                    return { started, first: first ?? done, done };
                }),
            ),
        );
        // The rows are not held behind the SLEEP which follows them.
        expect(times.done - times.first).toBeGreaterThan(500);
        expect(times.first - times.started).toBeLessThan(500);
    });

    test("statements() yields what was final, then throws", async () => {
        const seen: Array<number> = [];
        const exit = await seeded((db) =>
            Stream.runForEach(
                db.queryStatements(`SELECT * FROM wide LIMIT 3; THROW "nope"; RETURN 1`),
                (statement) =>
                    Effect.sync(() => {
                        seen.push(statement.index);
                    }),
            ),
        );
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" ? Reflect.get(Object(found.value), "_tag") : "none").toBe(
            "SurrealThrownError",
        );
        expect(seen).toEqual([0]);
    });

    test("rows keep statement order inside a transaction which is written in the query", async () => {
        // Inside BEGIN ... COMMIT the server sends the value of a statement after the rows of the
        // statements which follow it, once one has enough rows to be flushed. The rows are those
        // of the buffered answer, in its order, whichever order the server sent them in.
        const sql =
            "BEGIN; SELECT VALUE n FROM ONLY wide WHERE n = 1 LIMIT 1; SELECT VALUE n FROM wide; COMMIT;";
        const got = value(
            await seeded((db) =>
                Effect.gen(function* () {
                    const collected = yield* db.query(sql);
                    const rows = Array.from(yield* Stream.runCollect(db.queryRows(sql)));
                    return { collected, rows };
                }),
            ),
        );
        const expected = got.collected.flatMap((statement) =>
            Array.isArray(statement) ? statement : statement === undefined ? [] : [statement],
        );
        expect(got.rows).toEqual(expected);
        expect(got.rows[0]).toBe(1);
        expect(got.rows).toHaveLength(1 + RECORDS);
    });
});

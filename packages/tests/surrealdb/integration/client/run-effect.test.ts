/**
 * `runEffect` of the Promise facade against a real server over WebSocket and on the Node engine:
 * a library whose core is Effect runs its programs on the client or the session its caller gave
 * it. A program given to a session reaches that session's namespace and database, one given to
 * the client reaches the client's, and each settles as the facade's own calls do: a typed
 * failure rejects with the core's instance and a `timeout` abandons it.
 *
 * Needs the `surreal` binary and the built `@surrealdb/node`. Run from `packages/tests/surrealdb`:
 * `bun test ./integration/client/run-effect.test.ts`.
 */
/// <reference lib="esnext.disposable" />
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { NodeEngine } from "@surrealdb/node";
import { Effect, Layer, Redacted } from "effect";
import {
    Database,
    Namespace,
    Surreal,
    SurrealThrownError,
    Table,
    type WebSocketUrl,
} from "surrealdb";
import * as Facade from "../../../../sdk/src/promise/index.ts";
import { reason } from "../../unit/promise/support.ts";
import { startHookLimit } from "../limits.ts";
import { sessions, testOn } from "../server-version.ts";
import { type Server, start } from "./server.ts";

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

const namespace = Namespace("runeffect");
const clientDatabase = Database("client");
const sessionDatabase = Database("session");
const thing = new Table("thing");
const root = () => ({ username: "root", password: Redacted.make("root") });

/** What a library's program does: write a record, then read where it is. */
const program = Effect.gen(function* () {
    const surreal = yield* Surreal;
    yield* surreal.create(thing, { content: { at: "made" } });
    const [where, rows] = yield* surreal.query(
        "RETURN [session::ns(), session::db()]; RETURN count(SELECT * FROM thing);",
    );
    return { where, rows };
});

const failing = Effect.flatMap(Effect.service(Surreal), (surreal) => surreal.query("THROW 'no'"));
const slow = Effect.flatMap(Effect.service(Surreal), (surreal) => surreal.query("SLEEP 2s"));

/** Empties both databases, and selects the client's. */
const prepare = async <S>(db: Facade.PromiseSession<S>) => {
    await db.query(`
        DEFINE NAMESPACE IF NOT EXISTS runeffect; USE NS runeffect;
        DEFINE DATABASE IF NOT EXISTS client; DEFINE DATABASE IF NOT EXISTS session;
        USE DB client; REMOVE TABLE IF EXISTS thing; DEFINE TABLE thing SCHEMALESS;
        USE DB session; REMOVE TABLE IF EXISTS thing; DEFINE TABLE thing SCHEMALESS;
    `);
    await db.use({ namespace, database: clientDatabase });
};

/** Each program reaches its own session, and settles as a call does. */
const exercise = async <S>(db: Facade.PromiseSession<S>, session: Facade.PromiseSession<S>) => {
    await session.use({ namespace, database: sessionDatabase });
    expect(await session.runEffect(program)).toEqual({ where: ["runeffect", "session"], rows: 1 });
    expect(await session.runEffect(program)).toEqual({ where: ["runeffect", "session"], rows: 2 });
    expect(await db.runEffect(program)).toEqual({ where: ["runeffect", "client"], rows: 1 });
    expect(await session.select(thing)).toHaveLength(2);
    expect(await db.select(thing)).toHaveLength(1);

    const thrown = await reason(session.runEffect(failing));
    expect(thrown).toBeInstanceOf(SurrealThrownError);
    const timedOut = await reason(session.runEffect(slow, { timeout: 50 }));
    expect(timedOut).toBeInstanceOf(DOMException);
    expect(timedOut).toMatchObject({ name: "TimeoutError" });
};

describe("runEffect on a client and on a session, against SurrealDB", () => {
    // A second session over WebSocket needs the server's own sessions, from SurrealDB 3.0.0.
    testOn(sessions)(
        "on ws: each program reaches its own session, and settles as a call does",
        async () => {
            const url: WebSocketUrl = `ws://127.0.0.1:${server.port}/rpc`;
            await using db = await Facade.SurrealClient.connect(url, { auth: root });
            await prepare(db);
            await using session = await db.newSession({ auth: root });
            await exercise(db, session);
        },
    );

    test("on node: each program reaches its own session, and settles as a call does", async () => {
        await using db = await Facade.SurrealClient.connect(
            Surreal.layer().pipe(Layer.provideMerge(NodeEngine.layer({ storage: "memory" }))),
        );
        await prepare(db);
        await using session = await db.newSession();
        await exercise(db, session);
    });
});

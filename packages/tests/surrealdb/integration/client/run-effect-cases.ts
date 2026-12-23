import { expect } from "bun:test";
import { Database, Namespace, Surreal, SurrealThrownError, Table } from "@surrealdb/effect";
import { Effect } from "effect";
import type * as Facade from "../../../../sdk/src/promise/index.ts";
import { reason } from "../../unit/promise/support.ts";

const namespace = Namespace("runeffect");
const clientDatabase = Database("client");
const sessionDatabase = Database("session");
const thing = new Table("thing");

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
export const prepare = async <S>(db: Facade.PromiseSession<S>) => {
    await db.query(`
        DEFINE NAMESPACE IF NOT EXISTS runeffect; USE NS runeffect;
        DEFINE DATABASE IF NOT EXISTS client; DEFINE DATABASE IF NOT EXISTS session;
        USE DB client; REMOVE TABLE IF EXISTS thing; DEFINE TABLE thing SCHEMALESS;
        USE DB session; REMOVE TABLE IF EXISTS thing; DEFINE TABLE thing SCHEMALESS;
    `);
    await db.use({ namespace, database: clientDatabase });
};

/** Each program reaches its own session, and settles as a call does. */
export const exercise = async <S>(
    db: Facade.PromiseSession<S>,
    session: Facade.PromiseSession<S>,
) => {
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

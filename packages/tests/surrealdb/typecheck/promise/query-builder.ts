/**
 * A compile-only fixture: how a query-builder library that drives the 2.x client is written
 * against `surrealdb/promise` in 3.0. Nothing here runs; it is type-checked with the rest of the
 * type tests, so a change to the facade that breaks this usage fails the build.
 *
 * The library builds SurrealQL text and bindings, and hands them to the client. In 2.x it used
 * these parts of the client, each shown below in its 2.x form, as a comment, and its 3.0 form:
 * sessions, `beginTransaction`, retries, connection events and live subscriptions.
 */

import {
    BoundQuery,
    type Capability,
    Database,
    isTransactionConflict,
    Namespace,
    ok,
    type RecordId,
    type Surreal,
    statement,
    Table,
} from "@surrealdb/effect";
import {
    type Failures,
    isSurrealError,
    type PromiseQueryable,
    type StartupFailure,
    SurrealClient,
} from "@surrealdb/effect/promise";
import type { Layer } from "effect";
import { Schedule, Schema } from "effect";

/** What the library compiles a query to: text and bindings, as it did for 2.x. */
interface Compiled {
    readonly text: string;
    readonly bindings: Readonly<Record<string, unknown>>;
}

const User = Schema.Struct({ name: Schema.String, age: Schema.Number });
const user = new Table("user");

/** The client a WebSocket layer gives: every capability. */
type Db = SurrealClient<Capability.All>;

// ---------------------------------------------------------------------------------------------
// Connecting
// ---------------------------------------------------------------------------------------------

// 2.x:
//     const db = new Surreal();
//     await db.connect("ws://localhost:8000/rpc", { namespace: "app", database: "main" });
//     ...
//     await db.close();
declare const webSocket: Layer.Layer<Surreal | Capability.All, StartupFailure>;

export const connecting = async (): Promise<void> => {
    await using db = await SurrealClient.connect(webSocket, { timeout: "10 seconds" });
    await db.use({ namespace: Namespace("app"), database: Database("main") });
};

// ---------------------------------------------------------------------------------------------
// Running what the library built
// ---------------------------------------------------------------------------------------------

// 2.x:
//     const [rows] = await db.query<[User[]]>(compiled.text, compiled.bindings);
export const run = (db: PromiseQueryable<Capability.All>, compiled: Compiled) =>
    db.query(new BoundQuery(compiled.text, compiled.bindings), {
        decoder: Schema.Tuple([Schema.Array(User)]),
    });

/** Or as a typed statement, whose arguments the compiler checks at the call (decision 11). */
const usersOlderThan = statement({
    text: "SELECT * FROM user WHERE age > $age",
    bind: (age: number) => ok({ age }),
    decode: (results) => ok(results[0]),
    classify: false,
});
export const olderThan = (db: Db) => db.execute(usersOlderThan, [30]);

// ---------------------------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------------------------

// 2.x:
//     const session = await db.newSession();
//     await session.use({ namespace: "tenant", database: "main" });
//     try { await session.select(new Table("user")); } finally { await session.closeSession(); }
export const perTenant = async (db: Db, tenant: string) => {
    await using session = await db.newSession({
        namespace: Namespace(tenant),
        database: Database("main"),
    });
    return session.select(user, { decoder: Schema.Array(User) });
};

// ---------------------------------------------------------------------------------------------
// beginTransaction
// ---------------------------------------------------------------------------------------------

// 2.x:
//     const tx = await db.beginTransaction();
//     try {
//         await tx.query("UPDATE $from SET balance -= $amount", { from, amount });
//         await tx.query("UPDATE $to SET balance += $amount", { to, amount });
//         await tx.commit();
//     } catch (error) {
//         await tx.cancel();
//         throw error;
//     }
//
// 3.0: the transaction commits when the body resolves and cancels when it rejects. The handle
// cannot be kept past the body: a call on it after the end fails with `SurrealUsageError`.
export const transfer = (db: Db, from: RecordId, to: RecordId, amount: number) =>
    db.withTransaction(async (tx, signal) => {
        await tx.query("UPDATE $from SET balance -= $amount", {
            bindings: { from, amount },
            signal,
        });
        await tx.query("UPDATE $to SET balance += $amount", { bindings: { to, amount }, signal });
        return amount;
    });

// ---------------------------------------------------------------------------------------------
// Retries
// ---------------------------------------------------------------------------------------------

// 2.x:
//     await db.query(text, bindings).retry({ attempts: 3 });
//
// 3.0: a conflict is repeated only for a unit the client made atomic (decision 37). The body runs
// again in a new transaction, so it must be safe to run twice.
export const transferWithRetries = (db: Db, from: RecordId, to: RecordId) =>
    db.withTransaction(
        async (tx) => {
            await tx.query("UPDATE $from SET balance -= 1", { bindings: { from } });
            await tx.query("UPDATE $to SET balance += 1", { bindings: { to } });
        },
        { retryConflicts: Schedule.recurs(3) },
    );

/** A batch is one request in BEGIN and COMMIT, and can be repeated the same way. */
export const batch = (db: Db, compiled: ReadonlyArray<Compiled>) =>
    db.transaction(
        compiled.map((query) => new BoundQuery(query.text, query.bindings)),
        { retryConflicts: Schedule.recurs(3), timeout: "5 seconds" },
    );

/** What the library tells its caller, from the failures the type names. */
export const explain = async (db: Db, from: RecordId, to: RecordId): Promise<string> => {
    const call = transferWithRetries(db, from, to);
    try {
        await call;
        return "applied";
    } catch (thrown) {
        if (!isSurrealError(thrown)) return "abandoned";
        const failure: Failures<typeof call> | typeof thrown = thrown;
        if (isTransactionConflict(failure)) return "conflict, after every retry";
        if (failure._tag === "SurrealTransactionOutcomeUnknownError") return "read back first";
        return failure._tag;
    }
};

// ---------------------------------------------------------------------------------------------
// Connection events
// ---------------------------------------------------------------------------------------------

// 2.x:
//     db.subscribe("connected", () => log("up"));
//     db.subscribe("reconnecting", () => log("retrying"));
//     db.subscribe("disconnected", () => log("down"));
//
// 3.0: the connection's state is a value to read and a loop to watch, never a reference the
// caller can set (decision 35). Leaving the loop, or aborting its signal, stops watching.
export const watch = async (db: Db, log: (line: string) => void, signal: AbortSignal) => {
    log(`now ${await db.status()}`);
    for await (const status of db.statusChanges({ signal })) {
        if (status === "connected") log("up");
        else if (status === "reconnecting") log("retrying");
        else if (status === "closed") log("down");
    }
};

// ---------------------------------------------------------------------------------------------
// Live subscriptions
// ---------------------------------------------------------------------------------------------

// 2.x:
//     const live = await db.live(new Table("user"));
//     const unsubscribe = live.subscribe((message) => apply(message));
//     ...
//     unsubscribe();
//     await live.kill();
//
// 3.0: the subscription is a loop; when the loop ends, however it ends, the query is killed.
export const follow = async (
    db: Db,
    apply: (id: RecordId, value: { readonly name: string; readonly age: number }) => void,
    signal: AbortSignal,
) => {
    await using live = await db.live(user, { decoder: User, restart: true, signal });
    for await (const event of live) {
        if (event.action === "GAP") continue;
        apply(event.id, event.value);
    }
};

/** Rows of a large query, pulled as the loop asks for them. */
export const scan = async (db: Db, handle: (row: unknown) => void) => {
    for await (const row of db.queryRows("SELECT * FROM user", { bufferRows: 1024 })) handle(row);
};
